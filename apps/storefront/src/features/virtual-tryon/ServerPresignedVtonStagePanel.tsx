'use client';

import type { ReactNode, RefObject } from 'react';
import type { TryOnVisionInspectResponse } from '@atelier/contracts';
import { BeforeAfterSlider } from './BeforeAfterSlider';
import type { SavedTryOnLook } from './CompactCompareBar';
import { OpticalBlurVeil } from './OpticalBlurVeil';
import type { LightingPresetId, SessionPersonFrame } from './vton';
import type { TryOnSynthesisProgress } from './vton/types';
import {
  formatMmSsCountdown,
  type CapabilitiesBadgeInfo,
  type ServerVtonErrorBanner,
  type ServerVtonPortraitDraft,
  type ServerVtonSessionResult,
} from './vton/virtual-tryon-modal-helpers';

export interface AiStylistVisionCritiqueOverlayProps {
  stylistVisionLoading: boolean;
  stylistVisionOpen: boolean;
  stylistVisionResult: TryOnVisionInspectResponse | null;
  onRequestReview: () => void;
  onClose: () => void;
}

export function AiStylistVisionCritiqueOverlay({
  stylistVisionLoading,
  stylistVisionOpen,
  stylistVisionResult,
  onRequestReview,
  onClose,
}: AiStylistVisionCritiqueOverlayProps) {
  return (
    <>
      <button
        type="button"
        data-testid="tryon-ai-stylist-vision-btn"
        disabled={stylistVisionLoading}
        onClick={onRequestReview}
        className="absolute top-2.5 right-2.5 z-20 cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#18181B]/90 px-3 py-1 text-[10.5px] font-medium whitespace-nowrap text-[#FFFFFF] shadow-lg backdrop-blur-md transition-colors hover:bg-[#FFFFFF] hover:text-[#111111] disabled:cursor-wait disabled:opacity-70"
      >
        {stylistVisionLoading
          ? 'Đang phân tích phối đồ...'
          : '✦ AI Stylist nhận xét bộ vừa thử'}
      </button>

      {stylistVisionOpen && stylistVisionResult?.stylistCritique ? (
        <div
          data-testid="tryon-ai-stylist-vision-card"
          role="dialog"
          aria-label="AI Stylist nhận xét bộ vừa thử"
          className="absolute top-11 right-2.5 left-2.5 z-30 max-h-[calc(100%-3.5rem)] overflow-y-auto rounded-2xl border border-[#E5E5E3]/45 bg-[#18181B]/95 p-3.5 text-left text-[#FFFFFF] shadow-[0_24px_64px_rgba(0,0,0,0.88)] backdrop-blur-md sm:left-auto sm:w-[320px]"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-semibold tracking-[0.14em] uppercase text-[#FFFFFF]">
                ✦ AI Stylist Nhận Xét
              </span>
              <span className="rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-[#FFFFFF]">
                {Math.round(stylistVisionResult.stylistCritique.harmonyScore)}
                /100
              </span>
            </div>
            <button
              type="button"
              aria-label="Đóng nhận xét AI Stylist"
              onClick={onClose}
              className="cursor-pointer rounded-full px-1.5 py-0.5 text-xs text-[#A1A1AA] hover:bg-[#27272A] hover:text-[#FFFFFF]"
            >
              ✕
            </button>
          </div>

          <p className="mt-2 font-editorial text-sm font-medium leading-snug text-[#FFFFFF]">
            {stylistVisionResult.stylistCritique.headlineVi}
          </p>

          <div className="mt-2 space-y-1.5 text-[11px] leading-relaxed text-[#E5E5E3]/88">
            <p>
              <strong className="text-[#FFFFFF]">Phom dáng:</strong>{' '}
              {stylistVisionResult.stylistCritique.fitCommentVi}
            </p>
            <p>
              <strong className="text-[#FFFFFF]">Màu &amp; chất liệu:</strong>{' '}
              {stylistVisionResult.stylistCritique.colorMaterialNoteVi}
            </p>
          </div>

          {stylistVisionResult.stylistCritique.pairingSuggestionsVi.length > 0 ? (
            <div className="mt-2.5 rounded-xl border border-[#27272A] bg-[#111214]/80 p-2.5">
              <p className="text-[10px] font-semibold tracking-[0.1em] uppercase text-[#FFFFFF]">
                Gợi ý phối cùng
              </p>
              <ul className="mt-1 space-y-1 text-[10.5px] leading-snug text-[#E5E5E3]/88">
                {stylistVisionResult.stylistCritique.pairingSuggestionsVi.map(
                  (item) => (
                    <li key={item}>• {item}</li>
                  ),
                )}
              </ul>
            </div>
          ) : null}

          <p className="mt-2.5 border-t border-[#27272A] pt-1.5 text-[9.5px] text-[#A1A1AA]">
            Nguồn:{' '}
            {stylistVisionResult.aiProvider === 'ollama_vision'
              ? 'TryVibe Fashion Store AI'
              : 'Chế độ dự phòng CV'}
          </p>
        </div>
      ) : null}
    </>
  );
}

export interface ServerPresignedVtonStagePanelProps {
  serverFileInputRef: RefObject<HTMLInputElement | null>;
  serverResult: ServerVtonSessionResult | null;
  serverPortrait: ServerVtonPortraitDraft | null;
  hasValidAiResult: boolean;
  resolvedAfterUrl: string | null;
  serverPurgeSeconds: number;
  serverRunning: boolean;
  serverProgress: TryOnSynthesisProgress | null;
  serverErrorBanner: ServerVtonErrorBanner | null;
  serverPurgedNotice: boolean;
  serverFileError: string | null;
  serverPrivacyConsent: boolean;
  activeGarmentCount: number;
  capabilitiesBadge: CapabilitiesBadgeInfo;
  retentionMinutes: number;
  needsFullBodyFraming: boolean;
  personFrame: SessionPersonFrame | null;
  isViewingMotionReel: boolean;
  motionReelStageFrame: ReactNode;
  motionReelControlBar: ReactNode;
  lightingPreset: LightingPresetId;
  viewingSavedLook: SavedTryOnLook | null;
  activeGarmentSummaryText: string;
  canSaveCurrent: boolean;
  stylistVisionLoading: boolean;
  stylistVisionOpen: boolean;
  stylistVisionResult: TryOnVisionInspectResponse | null;
  onSelectFile: (file: File) => void;
  onImportCurrentFrame: () => void;
  onRunServerVton: () => void;
  onCancelServerVton: () => void;
  onChangePhoto: () => void;
  onPrivacyConsentChange: (checked: boolean) => void;
  onLightingPresetChange: (preset: LightingPresetId) => void;
  onSaveLook: () => void;
  onDownloadResult: () => void;
  onRequestStylistVision: () => void;
  onCloseStylistVision: () => void;
}

export function ServerPresignedVtonStagePanel({
  serverFileInputRef,
  serverResult,
  serverPortrait,
  hasValidAiResult,
  resolvedAfterUrl,
  serverPurgeSeconds,
  serverRunning,
  serverProgress,
  serverErrorBanner,
  serverPurgedNotice,
  serverFileError,
  serverPrivacyConsent,
  activeGarmentCount,
  capabilitiesBadge,
  retentionMinutes,
  needsFullBodyFraming,
  personFrame,
  isViewingMotionReel,
  motionReelStageFrame,
  motionReelControlBar,
  lightingPreset,
  viewingSavedLook,
  activeGarmentSummaryText,
  canSaveCurrent,
  stylistVisionLoading,
  stylistVisionOpen,
  stylistVisionResult,
  onSelectFile,
  onImportCurrentFrame,
  onRunServerVton,
  onCancelServerVton,
  onChangePhoto,
  onPrivacyConsentChange,
  onLightingPresetChange,
  onSaveLook,
  onDownloadResult,
  onRequestStylistVision,
  onCloseStylistVision,
}: ServerPresignedVtonStagePanelProps) {
  return (
    <div
      data-testid="server-vton-panel"
      className="relative flex h-full w-full flex-col items-center justify-center overflow-hidden"
    >
      <input
        ref={serverFileInputRef}
        type="file"
        data-testid="server-vton-file-input"
        accept="image/jpeg,image/png,image/webp"
        className="sr-only"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          event.target.value = '';
          if (picked) {
            onSelectFile(picked);
          }
        }}
      />

      {serverResult && serverPortrait && hasValidAiResult && resolvedAfterUrl ? (
        <div className="relative flex h-full w-full flex-col items-center justify-center gap-2">
          <div className="flex w-full max-w-[420px] shrink-0 flex-wrap items-center justify-between gap-1.5 rounded-xl border border-[#27272A] bg-[#111214]/92 px-3 py-1.5 text-[10px]">
            <div className="flex flex-wrap items-center gap-1.5">
              {serverResult.cacheHit ||
              serverResult.providerUsed.toUpperCase() === 'CACHE_HIT' ? (
                <span
                  data-testid="tryon-cache-hit-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-2.5 py-0.5 font-semibold text-[#FFFFFF]"
                >
                  <span>⚡</span>
                  <span>Kết quả tức thì · Không trừ lượt</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full border border-[#27272A] bg-[#18181B] px-2 py-0.5 text-[#E5E5E3]">
                  <span>✦</span>
                  <span>Thử Ảnh Chuẩn HD</span>
                </span>
              )}

              <span
                data-testid="tryon-hard-purge-countdown"
                className="inline-flex items-center gap-1 rounded-full border border-[#27272A] bg-[#18181B] px-2 py-0.5 font-mono text-[#FFFFFF]"
              >
                <span aria-hidden="true">⏱</span>
                <span>Xóa cứng sau {formatMmSsCountdown(serverPurgeSeconds)}</span>
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="server-vton-rerun-btn"
                disabled={serverRunning}
                onClick={onRunServerVton}
                className="cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-2.5 py-0.5 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111] disabled:opacity-50"
              >
                Thử mẫu đang chọn
              </button>
              <button
                type="button"
                onClick={onChangePhoto}
                className="cursor-pointer text-[10px] text-[#E5E5E3]/70 underline underline-offset-2 hover:text-[#FFFFFF]"
              >
                Đổi ảnh
              </button>
            </div>
          </div>

          <div className="relative flex min-h-0 w-full flex-1 items-center justify-center">
            {isViewingMotionReel ? (
              motionReelStageFrame
            ) : (
              <BeforeAfterSlider
                beforeImageUrl={serverPortrait.previewDataUrl}
                afterImageUrl={resolvedAfterUrl}
                lightingPreset={lightingPreset}
                onLightingPresetChange={onLightingPresetChange}
                remainingSeconds={serverPurgeSeconds}
                providerBadge={
                  serverResult.cacheHit
                    ? '⚡ Kết quả tức thì · Không trừ lượt'
                    : serverResult.providerDisplayBadge
                }
                garmentSummary={
                  viewingSavedLook
                    ? `Đang xem lại: ${viewingSavedLook.title}`
                    : activeGarmentSummaryText
                }
                onSaveLook={onSaveLook}
                onDownloadResult={onDownloadResult}
                canSave={canSaveCurrent}
              />
            )}

            <AiStylistVisionCritiqueOverlay
              stylistVisionLoading={stylistVisionLoading}
              stylistVisionOpen={stylistVisionOpen}
              stylistVisionResult={stylistVisionResult}
              onRequestReview={onRequestStylistVision}
              onClose={onCloseStylistVision}
            />

            <OpticalBlurVeil
              visible={serverRunning}
              resultKey={resolvedAfterUrl}
              progress={serverProgress}
              onCancel={onCancelServerVton}
            />
          </div>
          {motionReelControlBar}
        </div>
      ) : (
        <div className="relative flex aspect-[3/4] h-full max-h-full max-w-full flex-col justify-between overflow-y-auto rounded-2xl border border-[#27272A] bg-[#18181B]/94 p-4 text-[#FFFFFF] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]">
          <div className="space-y-1.5 text-center">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-3 py-0.5 text-[9.5px] font-medium tracking-[0.14em] uppercase text-[#FFFFFF]">
              <span aria-hidden="true">🔒</span>
              <span>
                {capabilitiesBadge.label} ({retentionMinutes}:00)
              </span>
            </span>
            <h3 className="font-editorial text-xl font-medium text-[#FFFFFF]">
              Thử Ảnh Chuẩn HD
            </h3>
            <p className="text-[11px] leading-relaxed text-[#A1A1AA]">
              Ảnh của bạn được xử lý trong không gian riêng tư, tự động xóa
              thông tin vị trí và hủy hoàn toàn sau {retentionMinutes} phút. Thử
              lại cùng mẫu không trừ thêm lượt.
            </p>
            {needsFullBodyFraming ? (
              <p
                data-testid="tryon-fullbody-framing-reminder"
                className="rounded-xl border border-amber-400/45 bg-amber-950/50 px-3 py-1.5 text-left text-[10.5px] leading-snug text-amber-100"
              >
                <strong className="text-[#FFFFFF]">Nhắc khung toàn thân:</strong>{' '}
                Thiết kế đang chọn thuộc Set phối / Quần Nam — nên dùng ảnh chụp
                toàn thân từ vai đến mắt cá để AI tạo sinh chuẩn phom.
              </p>
            ) : null}
          </div>

          {serverErrorBanner ? (
            <div
              role="alert"
              data-testid={
                serverErrorBanner.code === 'POSE_TOO_CLOSE'
                  ? 'tryon-pose-too-close-banner'
                  : 'tryon-quota-refund-banner'
              }
              className="my-2 rounded-xl border border-amber-400/55 bg-amber-950/65 p-3 text-left text-[11px] text-amber-100"
            >
              <div className="flex items-start justify-between gap-2">
                <p className="font-semibold text-[#FFFFFF]">
                  {serverErrorBanner.code === 'POSE_TOO_CLOSE'
                    ? 'Ảnh hơi gần khung hình'
                    : 'Thông báo thử đồ AI'}
                </p>
                {serverErrorBanner.quotaRefunded ? (
                  <span
                    data-testid="tryon-quota-refund-pill"
                    className="shrink-0 rounded-full border border-emerald-400/50 bg-emerald-950/70 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-200"
                  >
                    +1 lượt đã hoàn
                  </span>
                ) : null}
              </div>
              <p className="mt-1 leading-snug">{serverErrorBanner.message}</p>
              {serverErrorBanner.code === 'POSE_TOO_CLOSE' ? (
                <p className="mt-1 text-[10px] text-amber-200/90">
                  Gợi ý: Đứng lùi lại 80cm–1m để lộ rõ hai vai và thân trên, sau
                  đó chọn lại ảnh (lượt thử miễn phí của bạn đã được hoàn lại +1).
                </p>
              ) : null}
            </div>
          ) : null}

          {serverPurgedNotice ? (
            <div
              role="status"
              className="my-1.5 rounded-xl border border-[#27272A] bg-[#27272A]/90 px-3 py-2 text-center text-[11px] text-[#FFFFFF]"
            >
              ⏱ Ảnh phiên trước đã tự động xóa cứng sau 15:00 theo cam kết quyền
              riêng tư. Vui lòng chọn lại ảnh mới.
            </div>
          ) : null}

          <div className="my-2 flex flex-1 flex-col items-center justify-center gap-2.5">
            {serverPortrait ? (
              <div className="flex w-full items-center gap-3 rounded-xl border border-[#E5E5E3]/45 bg-[#18181B] p-2.5">
                <div className="aspect-[3/4] w-16 shrink-0 overflow-hidden rounded-lg border border-[#27272A] bg-[#111214]">
                  <img
                    src={serverPortrait.previewDataUrl}
                    alt="Ảnh chân dung sẵn sàng thử đồ AI"
                    className="h-full w-full object-cover"
                  />
                </div>
                <div className="min-w-0 flex-1 text-left">
                  <p className="truncate text-xs font-medium text-[#FFFFFF]">
                    {serverPortrait.label}
                  </p>
                  <p className="mt-0.5 font-mono text-[10px] text-[#E5E5E3]/85">
                    {serverPortrait.contentType
                      .replace('image/', '')
                      .toUpperCase()}{' '}
                    · {(serverPortrait.bytes.byteLength / 1024).toFixed(0)} KB ·
                    Ảnh hợp lệ
                  </p>
                  <button
                    type="button"
                    disabled={serverRunning}
                    onClick={() => serverFileInputRef.current?.click()}
                    className="mt-1.5 cursor-pointer text-[10.5px] text-[#FFFFFF] underline underline-offset-2 hover:text-white disabled:opacity-50"
                  >
                    Chọn ảnh khác
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex w-full flex-col items-center gap-2 rounded-xl border border-dashed border-[#27272A] bg-[#111214]/80 px-4 py-4 text-center">
                <p className="text-xs text-[#E5E5E3]/88">
                  Chọn ảnh chân dung chính diện (JPEG, PNG, WebP ≤ 10MB)
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    data-testid="server-vton-upload-btn"
                    disabled={!serverPrivacyConsent || serverRunning}
                    onClick={() => serverFileInputRef.current?.click()}
                    className="cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-4 py-1.5 text-[11px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    Chọn ảnh từ thiết bị
                  </button>
                  {personFrame ? (
                    <button
                      type="button"
                      data-testid="server-vton-use-current-frame-btn"
                      disabled={!serverPrivacyConsent || serverRunning}
                      onClick={onImportCurrentFrame}
                      className="cursor-pointer rounded-full border border-[#27272A] bg-[#18181B] px-3.5 py-1.5 text-[11px] text-[#E5E5E3] transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      Dùng ảnh khung hiện tại
                    </button>
                  ) : null}
                </div>
              </div>
            )}

            {serverFileError ? (
              <p
                role="alert"
                data-testid="server-vton-file-error"
                className="w-full rounded-lg border border-amber-400/45 bg-amber-950/50 px-3 py-1.5 text-center text-[10.5px] text-amber-100"
              >
                {serverFileError}
              </p>
            ) : null}
          </div>

          <div className="space-y-2.5 border-t border-[#27272A] pt-2.5">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[#27272A] bg-[#18181B]/85 p-2.5 text-left text-[10.5px] leading-snug text-[#E5E5E3]/90">
              <input
                type="checkbox"
                data-testid="server-vton-privacy-checkbox"
                checked={serverPrivacyConsent}
                onChange={(e) => onPrivacyConsentChange(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-[#FFFFFF]"
              />
              <span>
                Tôi đồng ý tải ảnh lên không gian riêng tư của{' '}
                <strong className="text-[#FFFFFF]">TryVibe</strong> để thử đồ AI
                và xác nhận ảnh sẽ tự động xóa hoàn toàn sau{' '}
                <strong className="text-[#FFFFFF]">15 phút</strong>.
              </span>
            </label>

            <button
              type="button"
              data-testid="server-vton-start-btn"
              disabled={
                !serverPrivacyConsent ||
                !serverPortrait ||
                serverRunning ||
                activeGarmentCount === 0
              }
              onClick={onRunServerVton}
              className="w-full cursor-pointer rounded-full bg-[#FFFFFF] px-4 py-2.5 text-[11px] font-bold tracking-[0.12em] uppercase text-[#111111] shadow-sm transition-all hover:bg-[#E5E5E3] active:translate-y-px disabled:cursor-not-allowed disabled:opacity-45"
            >
              {serverRunning
                ? 'ĐANG XỬ LÝ ẢNH THỬ ĐỒ CHUẨN HD...'
                : `✦ THỬ ẢNH CHUẨN HD (${activeGarmentCount} MÓN)`}
            </button>
          </div>

          <OpticalBlurVeil
            visible={serverRunning}
            resultKey={serverResult?.resultUrl ?? null}
            progress={serverProgress}
            onCancel={onCancelServerVton}
          />
        </div>
      )}
    </div>
  );
}
