'use client';

import { useEffect, useRef, useState } from 'react';
import {
  LIGHTING_PRESET_CSS_FILTER,
  type LightingPresetId,
} from './vton/types';

export interface BeforeAfterSliderProps {
  beforeImageUrl: string;
  afterImageUrl: string;
  lightingPreset: LightingPresetId;
  onLightingPresetChange: (preset: LightingPresetId) => void;
  remainingSeconds?: number;
  providerBadge?: string;
  garmentSummary?: string;
  onSaveLook?: () => void;
  onDownloadResult?: () => void;
  canSave?: boolean;
}

const LIGHTING_PRESET_OPTIONS: ReadonlyArray<{
  id: LightingPresetId;
  label: string;
  testId: string;
}> = [
  { id: 'morning', label: 'Nắng Sớm', testId: 'tryon-light-morning' },
  { id: 'atelier', label: 'Ánh Sáng Showroom', testId: 'tryon-light-atelier' },
  { id: 'evening', label: 'Đèn Tiệc Tối', testId: 'tryon-light-evening' },
];

const REVEAL_START_PCT = 15;
const REVEAL_END_PCT = 88;
const SWEEP_DURATION_MS = 850;

function easeOutQuinticCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - clamped, 3.2);
}

function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Interactive 3:4 Before / After comparison slider with:
 * - Strict P0-3 invariant: refuses to render if `afterImageUrl` is missing or identical to `beforeImageUrl`
 * - Instant `0ms` CSS photometric lighting filter applied directly onto the synthesized `after` image
 *   (NO redundant GPU synthesis re-trigger!)
 * - Decluttered Anywear-grade HUD (<= 3 elements inside the portrait frame: subtle top-left TTL pill,
 *   curtain divider handle, and 3 minimal bottom-left ghost icons `[Phóng to, So sánh, Lưu/Tải]`)
 * - SKU summary, provider badge, and Lighting Preset pills docked cleanly OUTSIDE below the photo frame!
 */
export function BeforeAfterSlider({
  beforeImageUrl,
  afterImageUrl,
  lightingPreset,
  onLightingPresetChange,
  remainingSeconds,
  providerBadge,
  garmentSummary,
  onSaveLook,
  onDownloadResult,
  canSave = true,
}: BeforeAfterSliderProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const userInteractedRef = useRef(false);
  const [splitPct, setSplitPct] = useState(REVEAL_END_PCT);
  const [dragging, setDragging] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);

  const isStrictlyValidAiResult = Boolean(
    beforeImageUrl &&
      afterImageUrl &&
      afterImageUrl.trim().length > 0 &&
      afterImageUrl !== beforeImageUrl,
  );

  const clampedPct = Math.max(0, Math.min(100, splitPct));
  const roundedPct = Math.round(clampedPct);

  // Smooth one-shot 15% -> 88% (0.85s) curtain reveal whenever a fresh AI synthesis arrives
  useEffect(() => {
    if (!isStrictlyValidAiResult) return undefined;
    userInteractedRef.current = false;

    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (prefersReduced) {
      setSplitPct(REVEAL_END_PCT);
      return undefined;
    }

    let rafId = 0;
    let cancelled = false;
    setSplitPct(REVEAL_START_PCT);
    const startedAt = performance.now();

    const tick = (now: number) => {
      if (cancelled || userInteractedRef.current) return;
      const progress = Math.min(
        1,
        Math.max(0, (now - startedAt) / SWEEP_DURATION_MS),
      );
      const eased = easeOutQuinticCubic(progress);
      setSplitPct(
        REVEAL_START_PCT + (REVEAL_END_PCT - REVEAL_START_PCT) * eased,
      );
      if (progress < 1) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        setSplitPct(REVEAL_END_PCT);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [afterImageUrl, beforeImageUrl, isStrictlyValidAiResult]);

  // Escape closes zoom lightbox first
  useEffect(() => {
    if (!zoomOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setZoomOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [zoomOpen]);

  if (!isStrictlyValidAiResult) {
    return null;
  }

  const updateFromClientX = (clientX: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    userInteractedRef.current = true;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPct(Math.max(0, Math.min(100, pct)));
  };

  const afterPhotometricFilter =
    LIGHTING_PRESET_CSS_FILTER[lightingPreset] ??
    LIGHTING_PRESET_CSS_FILTER.atelier;
  const isInstantCacheBadge = Boolean(providerBadge?.includes('⚡'));

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2">
      {/* 3:4 Portrait Stage — Strictly <= 3 ultra-clean HUD elements inside the image frame */}
      <div className="relative flex min-h-0 flex-1 w-full items-center justify-center">
        <div
          ref={stageRef}
          data-testid="before-after-slider"
          data-lighting-preset={lightingPreset}
          role="slider"
          tabIndex={0}
          aria-label="Kéo thanh so sánh Trước và Sau khi thử đồ"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={roundedPct}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') {
              event.preventDefault();
              userInteractedRef.current = true;
              setSplitPct((prev) => Math.max(0, prev - 5));
            } else if (event.key === 'ArrowRight') {
              event.preventDefault();
              userInteractedRef.current = true;
              setSplitPct((prev) => Math.min(100, prev + 5));
            } else if (event.key === 'Home') {
              event.preventDefault();
              userInteractedRef.current = true;
              setSplitPct(0);
            } else if (event.key === 'End') {
              event.preventDefault();
              userInteractedRef.current = true;
              setSplitPct(100);
            }
          }}
          onPointerDown={(event) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest('[data-slider-control="true"]')) {
              return;
            }
            setDragging(true);
            event.currentTarget.setPointerCapture(event.pointerId);
            updateFromClientX(event.clientX);
          }}
          onPointerMove={(event) => {
            if (!dragging) return;
            updateFromClientX(event.clientX);
          }}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          className="relative aspect-[3/4] h-full max-h-full max-w-full cursor-ew-resize select-none overflow-hidden rounded-2xl border border-[#B08A4A]/45 bg-[#1C1410] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)] touch-none focus:outline-none focus-visible:ring-2 focus-visible:ring-[#EBCF8F]/75"
        >
          {/* Base Layer (Right side = Trước / Original Locked Session Person Frame) */}
          <img
            src={beforeImageUrl}
            alt="Ảnh gốc trước khi thử đồ"
            data-testid="before-after-before-img"
            draggable={false}
            className="block h-full w-full object-cover"
          />

          {/* Curtain Reveal Layer (Left side 0..splitPct% = Sau / Valid Synthesized AI Image with 0ms CSS Lighting) */}
          <div
            className="pointer-events-none absolute inset-0 overflow-hidden"
            style={{ clipPath: `inset(0 ${100 - clampedPct}% 0 0)` }}
          >
            <img
              src={afterImageUrl}
              alt="Sau khi thử đồ TryVibe"
              data-testid="before-after-after-img"
              draggable={false}
              style={{ filter: afterPhotometricFilter }}
              className="h-full w-full object-cover transition-[filter] duration-200 ease-out"
            />
          </div>

          {/* HUD #1: Subtle Top-Left TTL Pill */}
          {typeof remainingSeconds === 'number' ? (
            <span
              data-testid="tryon-privacy-countdown"
              className="pointer-events-none absolute top-3 left-3 z-20 inline-flex items-center gap-1 rounded-full border border-[#EBCF8F]/35 bg-[#1C1410]/72 px-2.5 py-0.5 font-mono text-[10px] tracking-[0.04em] text-[#EBCF8F] backdrop-blur-md"
            >
              <span aria-hidden="true">🔒</span>
              <span>{formatCountdown(remainingSeconds)}</span>
            </span>
          ) : null}

          {/* HUD #2: Clean Vertical Champagne-Gold Curtain Divider + Interactive Handle */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 z-10 w-[1.5px] bg-[#EBCF8F]/95 shadow-[0_0_16px_rgba(235,207,143,0.9)]"
            style={{ left: `${clampedPct}%` }}
          >
            <div className="absolute top-1/2 left-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 whitespace-nowrap rounded-full border border-[#EBCF8F]/85 bg-[#1C1410]/88 px-2.5 py-1 text-[10px] font-medium tracking-[0.05em] text-[#EBCF8F] shadow-[0_8px_24px_rgba(0,0,0,0.75)] backdrop-blur-md">
              <span>◀ Sau</span>
              <span className="text-[#B08A4A]">|</span>
              <span>Trước ▶</span>
            </div>
          </div>

          {/* HUD #3: Minimal Bottom-Left 3 Anywear Ghost Icons [Phóng to, So sánh, Lưu/Tải] */}
          <div
            data-slider-control="true"
            data-testid="tryon-stage-ghost-hud"
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute bottom-3 left-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-[#FBF7EF]/15 bg-[#1C1410]/68 p-1 backdrop-blur-md"
          >
            <button
              type="button"
              data-testid="tryon-hud-zoom-btn"
              title="Phóng to chi tiết vải"
              aria-label="Phóng to ảnh kết quả"
              onClick={() => setZoomOpen(true)}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-xs text-[#FBF7EF]/90 transition-colors hover:bg-[#EBCF8F]/20 hover:text-[#EBCF8F]"
            >
              ↗
            </button>
            <button
              type="button"
              data-testid="tryon-hud-compare-toggle-btn"
              title={
                roundedPct >= 95
                  ? 'Chia đôi 50/50 Trước & Sau'
                  : 'Xem trọn ảnh Sau (100%)'
              }
              aria-label="Chuyển đổi góc so sánh Trước và Sau"
              onClick={() => {
                userInteractedRef.current = true;
                setSplitPct((prev) => (prev >= 95 ? 50 : 100));
              }}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-xs text-[#FBF7EF]/90 transition-colors hover:bg-[#EBCF8F]/20 hover:text-[#EBCF8F]"
            >
              ⇆
            </button>
            {onSaveLook || onDownloadResult ? (
              <button
                type="button"
                data-testid="tryon-hud-save-download-btn"
                title={
                  onSaveLook && canSave
                    ? 'Lưu vào khay so sánh'
                    : 'Tải ảnh kết quả AI'
                }
                aria-label="Lưu hoặc tải ảnh kết quả AI"
                onClick={() => {
                  if (onSaveLook && canSave) {
                    onSaveLook();
                  } else {
                    onDownloadResult?.();
                  }
                }}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-xs text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F]/20"
              >
                {onSaveLook && canSave ? '♡' : '⬇'}
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {/* Clean 2-Row External Control Dock BELOW Photo Frame (ZERO face/torso occlusion & ZERO title crushing!) */}
      <div
        data-testid="tryon-external-lighting-dock"
        className="flex w-full max-w-[520px] shrink-0 flex-col gap-1.5 rounded-xl border border-[#B08A4A]/28 bg-[#18110D]/92 px-3 py-2"
      >
        {providerBadge || garmentSummary ? (
          <div className="flex min-w-0 w-full flex-wrap items-center gap-x-2 gap-y-1">
            {providerBadge ? (
              <span
                data-testid="tryon-provider-badge"
                className={`shrink-0 rounded-full border px-2 py-0.5 text-[9.5px] font-medium tracking-[0.03em] whitespace-nowrap ${
                  isInstantCacheBadge
                    ? 'border-[#EBCF8F]/65 bg-[#2B2019] text-[#EBCF8F]'
                    : 'border-[#B08A4A]/40 bg-[#221813] text-[#F4EBDA]'
                }`}
              >
                {providerBadge}
              </span>
            ) : null}
            {garmentSummary ? (
              <p
                data-testid="tryon-dock-garment-summary"
                title={garmentSummary}
                className="min-w-0 flex-1 text-[11px] font-medium leading-snug text-[#F4EBDA]/92"
              >
                {garmentSummary}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="flex w-full flex-wrap items-center justify-between gap-2 border-t border-[#B08A4A]/18 pt-1.5">
          <span className="text-[9.5px] font-medium tracking-[0.08em] uppercase text-[#EBD9B4]/68">
            Ánh sáng phòng thử
          </span>

          <div
            role="group"
            aria-label="Chọn ánh sáng phòng thử (áp dụng tức thì 0ms)"
            className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-full border border-[#B08A4A]/35 bg-[#120C09] p-0.5"
          >
            {LIGHTING_PRESET_OPTIONS.map((option) => {
              const isActive = lightingPreset === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  data-testid={option.testId}
                  aria-pressed={isActive}
                  onClick={() => onLightingPresetChange(option.id)}
                  className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10px] font-medium tracking-[0.04em] whitespace-nowrap transition-all ${
                    isActive
                      ? 'bg-gradient-to-r from-[#EBCF8F] to-[#C8A25D] text-[#1C1410] shadow-sm'
                      : 'text-[#FBF7EF]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Crisp Lightbox Zoom Modal */}
      {zoomOpen ? (
        <div
          data-testid="tryon-zoom-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="Phóng to kết quả thử đồ AI"
          onClick={() => setZoomOpen(false)}
          className="fixed inset-0 z-[1350] flex items-center justify-center bg-[#0F0A08]/92 p-4 backdrop-blur-md"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative flex max-h-[92svh] max-w-[92vw] flex-col items-center gap-2"
          >
            <img
              src={afterImageUrl}
              alt="Ảnh thử đồ phóng to TryVibe"
              style={{ filter: afterPhotometricFilter }}
              className="max-h-[84svh] w-auto rounded-2xl border border-[#EBCF8F]/45 object-contain shadow-2xl"
            />
            <button
              type="button"
              onClick={() => setZoomOpen(false)}
              className="cursor-pointer rounded-full border border-[#EBCF8F]/60 bg-[#1C1410] px-4 py-1.5 text-xs font-medium text-[#EBCF8F] hover:bg-[#EBCF8F] hover:text-[#1C1410]"
            >
              ✕ Đóng phóng to
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
