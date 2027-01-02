'use client';

import { useEffect, useRef, useState } from 'react';
import type { TryOnSynthesisProgress } from './vton/types';

export interface OpticalBlurVeilProps {
  /** True while AI synthesis or live Hot-Swap is actively running */
  visible: boolean;
  /** Monotonic key or URL of the synthesized result; triggers the 520ms dissolve reveal on completion */
  resultKey?: string | null;
  /** Optional legacy 0..3 step index */
  stepIndex?: number;
  /** Live Socket.io + polling progress telemetry (`12% -> 40% -> 75% -> 100%`) */
  progress?: TryOnSynthesisProgress | null;
  /** Optional compact variant for FloatingTryOnPiP */
  compact?: boolean;
  /** Optional override for top-left engine badge */
  badgeLabel?: string;
  /** Optional override for center headline */
  headline?: string;
  /** Optional override for bottom-left footer note */
  footerNote?: string;
  /** True once a 3D preview is visible underneath: the veil stops hiding the photo and says what it shows */
  preview3d?: boolean;
  /** Non-blocking cancel handler */
  onCancel?: () => void;
}

type VeilPhase = 'hidden' | 'blackout' | 'blur' | 'dissolve';

const COLD_START_STEPS = [
  'Đang khởi tạo Phòng Thử Đồ AI TryVibe...',
  'Đang nhận diện phom dáng & tỷ lệ cơ thể...',
  'Đang mô phỏng chất liệu vải, nếp gấp & ánh sáng...',
  'Đang hoàn thiện ảnh thử đồ chuẩn HD sắc nét...',
] as const;

const STEP_DEFAULT_PCT = [12, 40, 75, 96] as const;
const BLACKOUT_MS = 180;
const DISSOLVE_MS = 520;

/**
 * 4-beat Anywear optical transition veil (`video2.mp4` 00:07.60–00:10.50):
 *   1. `Blackout mềm (180ms)` — quick soft cocoa veil fade-in
 *   2. `OpticalBlurVeil blur(20px)` — frosted 20px blur over portrait + live Socket.io progress
 *   3. `Swap` — holds peak frost as synthesized frame mounts underneath
 *   4. `Smooth dissolve blur(20px) -> blur(0px) (520ms)` — reveals `<BeforeAfterSlider />` cleanly
 */
export function OpticalBlurVeil({
  visible,
  resultKey,
  stepIndex,
  progress,
  compact = false,
  badgeLabel,
  headline,
  footerNote,
  preview3d = false,
  onCancel,
}: OpticalBlurVeilProps) {
  const [phase, setPhase] = useState<VeilPhase>(visible ? 'blackout' : 'hidden');
  const [autoStep, setAutoStep] = useState(0);
  const wasVisibleRef = useRef(visible);
  const lastResultKeyRef = useRef(resultKey ?? null);
  const activeJobIdRef = useRef<string | undefined>(progress?.jobId);
  const highWaterPctRef = useRef<number>(
    visible && progress
      ? Math.max(4, Math.min(100, Math.round(progress.progressPct)))
      : 0,
  );
  const lastLiveStageLabelRef = useRef<string>(
    visible ? progress?.stageLabel?.trim() ?? '' : '',
  );

  // Reset monotonic progress high-water mark ONLY on a new visible run or a genuinely new jobId
  if (!visible && !wasVisibleRef.current) {
    highWaterPctRef.current = 0;
    lastLiveStageLabelRef.current = '';
    activeJobIdRef.current = undefined;
  } else if (visible && !wasVisibleRef.current) {
    highWaterPctRef.current = 0;
    lastLiveStageLabelRef.current = '';
    activeJobIdRef.current = progress?.jobId;
  } else if (progress?.jobId) {
    if (
      activeJobIdRef.current &&
      activeJobIdRef.current !== progress.jobId
    ) {
      highWaterPctRef.current = 0;
      lastLiveStageLabelRef.current = '';
    }
    activeJobIdRef.current = progress.jobId;
  }

  // 4-beat phase state machine: hidden -> blackout (180ms) -> blur (20px) -> dissolve (520ms) -> hidden
  useEffect(() => {
    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (visible) {
      wasVisibleRef.current = true;
      if (prefersReduced) {
        setPhase('blur');
        return undefined;
      }
      setPhase('blackout');
      const timer = window.setTimeout(() => {
        setPhase('blur');
      }, BLACKOUT_MS);
      return () => window.clearTimeout(timer);
    }

    if (wasVisibleRef.current) {
      wasVisibleRef.current = false;
      const hadFreshResult =
        Boolean(resultKey) && resultKey !== lastResultKeyRef.current;
      lastResultKeyRef.current = resultKey ?? null;

      if (prefersReduced || !hadFreshResult) {
        setPhase('hidden');
        return undefined;
      }

      setPhase('dissolve');
      const timer = window.setTimeout(() => {
        setPhase('hidden');
      }, DISSOLVE_MS);
      return () => window.clearTimeout(timer);
    }

    lastResultKeyRef.current = resultKey ?? null;
    return undefined;
  }, [visible, resultKey]);

  // Smooth fallback progress advance when Socket.io hasn't emitted a tick yet
  useEffect(() => {
    if (!visible || typeof stepIndex === 'number' || progress) {
      if (!visible) setAutoStep(0);
      return undefined;
    }
    setAutoStep(0);
    const timer = window.setInterval(() => {
      setAutoStep((prev) => (prev < COLD_START_STEPS.length - 1 ? prev + 1 : prev));
    }, 3500);
    return () => window.clearInterval(timer);
  }, [visible, stepIndex, progress]);

  if (phase === 'hidden') {
    return null;
  }

  const derivedStep = progress
    ? progress.progressPct >= 90
      ? 3
      : progress.progressPct >= 62
        ? 2
        : progress.progressPct >= 28
          ? 1
          : 0
    : undefined;

  const activeStep =
    typeof derivedStep === 'number'
      ? derivedStep
      : typeof stepIndex === 'number'
        ? Math.max(0, Math.min(COLD_START_STEPS.length - 1, Math.floor(stepIndex)))
        : autoStep;

  const rawProgressPct = progress
    ? Math.max(4, Math.min(100, Math.round(progress.progressPct)))
    : STEP_DEFAULT_PCT[activeStep] ?? 12;

  const isCompletedProgress = progress?.status === 'COMPLETED';
  const progressPct = isCompletedProgress
    ? 100
    : Math.max(highWaterPctRef.current, rawProgressPct);

  if (visible && progressPct > highWaterPctRef.current) {
    highWaterPctRef.current = progressPct;
  }

  const stepTotal = progress?.stepTotal && progress.stepTotal > 1 ? progress.stepTotal : 1;
  const stepCurrent = progress?.stepCurrent
    ? Math.max(1, Math.min(stepTotal, progress.stepCurrent))
    : 1;

  const rawStageLabel = progress?.stageLabel?.trim();
  const isRegressiveTick =
    Boolean(progress) &&
    !isCompletedProgress &&
    rawProgressPct < highWaterPctRef.current;

  if (visible && rawStageLabel && rawStageLabel.length > 0 && !isRegressiveTick) {
    lastLiveStageLabelRef.current = rawStageLabel;
  }

  const stageLabel =
    (!isRegressiveTick && rawStageLabel && rawStageLabel.length > 0
      ? rawStageLabel
      : lastLiveStageLabelRef.current) ||
    COLD_START_STEPS[activeStep] ||
    'Đang chuẩn bị thử đồ AI chuẩn HD...';

  const isBlackout = phase === 'blackout';
  const isDissolving = phase === 'dissolve';
  const isClear = isDissolving || preview3d;

  return (
    <div
      data-testid="optical-blur-veil"
      data-veil-phase={phase}
      role="status"
      aria-live="polite"
      aria-label="Đang tạo ảnh thử đồ AI TryVibe"
      style={{
        backdropFilter: isClear
          ? 'blur(0px)'
          : isBlackout
            ? 'blur(8px)'
            : 'blur(20px)',
        WebkitBackdropFilter: isClear
          ? 'blur(0px)'
          : isBlackout
            ? 'blur(8px)'
            : 'blur(20px)',
        backgroundColor: isClear
          ? 'rgba(17, 18, 20, 0)'
          : isBlackout
            ? 'rgba(17, 18, 20, 0.84)'
            : 'rgba(17, 18, 20, 0.48)',
        opacity: isDissolving ? 0 : 1,
        transition: isDissolving
          ? `opacity ${DISSOLVE_MS}ms cubic-bezier(0.22, 1, 0.36, 1), backdrop-filter ${DISSOLVE_MS}ms cubic-bezier(0.22, 1, 0.36, 1), background-color ${DISSOLVE_MS}ms ease-out`
          : `opacity ${BLACKOUT_MS}ms ease-out, backdrop-filter 280ms ease-out, background-color 280ms ease-out`,
      }}
      className={`absolute inset-0 z-30 flex flex-col items-center justify-between overflow-hidden rounded-2xl text-[#FFFFFF] ${
        isDissolving ? 'pointer-events-none' : 'pointer-events-auto'
      } ${compact ? 'p-3' : 'p-4'}`}
    >
      {/* Top minimal live badge */}
      <div className="flex w-full items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/30 bg-[#111214]/86 px-2.5 py-1 text-[10px] font-medium tracking-[0.12em] uppercase text-[#FFFFFF]">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#FFFFFF]" />
          <span>{badgeLabel || (compact ? 'TryVibe AI' : 'Thử Ảnh Chuẩn HD')}</span>
        </span>

        <div className="flex items-center gap-1.5">
          {stepTotal > 1 ? (
            <span
              data-testid="optical-scan-step-badge"
              className="rounded-full border border-[#FFFFFF]/35 bg-[#27272A]/90 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#FFFFFF]"
            >
              Bước {stepCurrent}/{stepTotal}
            </span>
          ) : null}
          <span
            data-testid="optical-scan-progress-pct"
            className="rounded-full border border-[#FFFFFF]/25 bg-[#111214]/90 px-2.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-[#E5E5E5]"
          >
            {progressPct}%
          </span>
        </div>
      </div>

      {/* Center luminous studio spinner */}
      <div
        className={`my-auto flex-col items-center gap-2.5 text-center ${preview3d ? 'hidden' : 'flex'}`}
      >
        <div
          className={`relative flex items-center justify-center rounded-full border border-[#FFFFFF]/30 bg-[#111214]/78 shadow-[0_0_36px_rgba(255,255,255,0.2)] ${
            compact ? 'h-11 w-11' : 'h-14 w-14'
          }`}
        >
          <span
            aria-hidden="true"
            className="absolute inset-0 animate-spin rounded-full border-2 border-transparent border-t-[#FFFFFF] border-r-[#E5E5E5]/55"
          />
          <span className="font-editorial text-lg text-[#FFFFFF]">✦</span>
        </div>

        {!compact ? (
          <p className="font-editorial text-lg font-light tracking-wide text-[#FFFFFF]">
            {headline || 'Đang ướm thử trang phục TryVibe...'}
          </p>
        ) : null}
      </div>

      {preview3d ? (
        <p className="mt-auto mb-2 rounded-lg bg-[#111214]/86 px-3 py-1.5 text-center text-[12px] leading-snug text-[#FFFFFF]">
          Minh hoạ phom áo, chưa phải ảnh thử
        </p>
      ) : null}

      {/* Bottom slim progress rail + non-blocking Cancel */}
      <div
        className={`w-full rounded-xl border border-[#FFFFFF]/22 bg-[#111214]/90 shadow-2xl ${
          compact ? 'p-2.5' : 'max-w-[348px] p-3'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <p
            data-testid="optical-scan-stage-label"
            title={stageLabel}
            className={`line-clamp-2 font-medium tabular-nums text-[#FFFFFF] ${
              compact ? 'text-[10px] leading-tight' : 'text-[11.5px] leading-snug'
            }`}
          >
            {stageLabel}
          </p>
          <span className="shrink-0 font-mono text-[10px] font-semibold tabular-nums text-[#FFFFFF]">
            {progressPct}%
          </span>
        </div>

        <div
          role="progressbar"
          data-testid="optical-scan-progress-bar"
          aria-label="Tiến độ tạo sinh thử đồ AI"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progressPct}
          className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#27272A]"
        >
          <div
            className="h-full rounded-full bg-gradient-to-r from-[#A1A1AA] via-[#E5E5E5] to-[#FFFFFF] shadow-[0_0_12px_rgba(255,255,255,0.5)] transition-[width] duration-500 ease-out will-change-[width]"
            style={{ width: `${progressPct}%` }}
          />
        </div>

        {onCancel ? (
          <div className="mt-2 flex items-center justify-between gap-2 pt-0.5">
            {!compact ? (
              <span className="text-[9.5px] text-[#E5E5E5]/70">
                {footerNote || 'Bảo mật riêng tư · Tự xóa ảnh sau 15 phút'}
              </span>
            ) : (
              <span />
            )}
            <button
              type="button"
              data-testid="tryon-cancel-synthesis-btn"
              onClick={onCancel}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[#FFFFFF]/30 bg-[#27272A] px-2.5 py-0.5 text-[10px] font-medium text-[#E5E5E5] transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
            >
              <span aria-hidden="true">✕</span>
              <span>Hủy</span>
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
