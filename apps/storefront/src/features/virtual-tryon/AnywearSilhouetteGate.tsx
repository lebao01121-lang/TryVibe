'use client';

import { useId } from 'react';
import {
  requiresFullBodyFraming,
  type GarmentLayerCategory,
  type TryOnGarmentCategory,
} from '@atelier/contracts';

export type SilhouetteGateTone = 'neutral' | 'amber' | 'gold';

export interface AnywearSilhouetteGateProps {
  /** Whether the selected garment requires full-body framing (OVERALL, LOWER, AO_DAI) */
  fullBodyRequired?: boolean;
  /** Optional garment category resolved via `requiresFullBodyFraming` */
  garmentCategory?: TryOnGarmentCategory | GarmentLayerCategory | null;
  /** True when `evaluatePoseGates` detects user is standing too close or missing knees/ankles */
  isTooClose: boolean;
  /** True when all pose, full-body & image quality gates pass — smoothly dissolves mask to opacity 0 */
  gatePassed: boolean;
  /** Visual alignment tone driven directly by `evaluatePoseGates` */
  guideTone: SilhouetteGateTone;
  /** Optional compact Vietnamese guidance hint */
  hint?: string;
  /** Optional real-time sharpness / backlit glare / haze warning */
  qualityWarning?: string | null;
  /** Optional full-body ankle/knee framing warning */
  framingWarning?: string | null;
}

/**
 * Anywear-inspired inverted translucent dark mask (`rgba(16, 12, 10, 0.72)`) cutting out
 * a crisp glowing silhouette:
 * - Head-and-shoulders cutout for `UPPER` / `OUTERWEAR`
 * - Head-to-ankle full-body cutout for `OVERALL` / `LOWER` / `AO_DAI`
 *
 * Drives directly off `evaluatePoseGates`: shows crisp `"Step back · Lùi lại 1 bước"` /
 * full-body ankle framing or real-time blur/haze quality warnings, and smoothly dissolves
 * (`opacity: 0`) ONLY once framing, distance, sharpness, and lighting all pass.
 */
export function AnywearSilhouetteGate({
  fullBodyRequired,
  garmentCategory,
  isTooClose,
  gatePassed,
  guideTone,
  hint,
  qualityWarning,
  framingWarning,
}: AnywearSilhouetteGateProps) {
  const rawMaskId = useId();
  const maskId = `anywear-cutout-${rawMaskId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const isFullBody =
    typeof fullBodyRequired === 'boolean'
      ? fullBodyRequired
      : requiresFullBodyFraming(garmentCategory);

  const hasAmberWarning =
    isTooClose ||
    Boolean(framingWarning) ||
    Boolean(qualityWarning) ||
    guideTone === 'amber';

  const glowStroke =
    guideTone === 'gold' && !hasAmberWarning
      ? '#EBCF8F'
      : hasAmberWarning
        ? '#F5B74F'
        : 'rgba(251, 247, 239, 0.82)';

  const glowShadow =
    guideTone === 'gold' && !hasAmberWarning
      ? 'drop-shadow(0 0 14px rgba(235, 207, 143, 0.85))'
      : hasAmberWarning
        ? 'drop-shadow(0 0 12px rgba(245, 183, 79, 0.75))'
        : 'drop-shadow(0 0 10px rgba(251, 247, 239, 0.45))';

  // Crisp couture silhouette paths (300×400 portrait 3:4 coordinate space)
  // Upper-body cutout: centered head + neck + shoulders + torso down to bottom edge
  const upperBodyCutoutPath =
    'M 150 48 C 171 48 186 66 186 90 C 186 108 177 123 167 130 C 167 141 174 147 194 154 C 222 164 240 189 245 232 L 254 402 L 46 402 L 55 232 C 60 189 78 164 106 154 C 126 147 133 141 133 130 C 123 123 114 108 114 90 C 114 66 129 48 150 48 Z';

  // Full-body head-to-ankle cutout for OVERALL dresses / LOWER trousers / AO_DAI
  const fullBodyCutoutPath =
    'M 150 28 C 164 28 174 40 174 56 C 174 68 168 78 161 84 C 161 92 167 97 182 103 C 201 111 210 129 208 162 L 201 206 C 211 244 218 298 220 364 C 220 374 212 380 202 380 L 166 380 C 159 380 154 374 154 364 L 152 292 L 148 292 L 146 364 C 146 374 141 380 134 380 L 98 380 C 88 380 80 374 80 364 C 82 298 89 244 99 206 L 92 162 C 90 129 99 111 118 103 C 133 97 139 92 139 84 C 132 78 126 68 126 56 C 126 40 136 28 150 28 Z';

  const activePath = isFullBody ? fullBodyCutoutPath : upperBodyCutoutPath;
  const showStepBackPill = (isTooClose || Boolean(framingWarning)) && !gatePassed;
  const showQualityPill = !showStepBackPill && Boolean(qualityWarning) && !gatePassed;

  return (
    <div
      data-testid="anywear-silhouette-gate"
      data-gate-passed={String(gatePassed)}
      data-too-close={String(isTooClose)}
      data-quality-warning={String(Boolean(qualityWarning))}
      data-framing-mode={isFullBody ? 'full-body' : 'upper-body'}
      aria-hidden={!showStepBackPill && !showQualityPill}
      className={`pointer-events-none absolute inset-0 z-10 transition-opacity duration-500 ease-out ${
        gatePassed ? 'opacity-0' : 'opacity-100'
      }`}
    >
      <svg
        viewBox="0 0 300 400"
        preserveAspectRatio="xMidYMid slice"
        data-testid="smart-mirror-silhouette-guide"
        data-guide-tone={guideTone}
        data-framing-mode={isFullBody ? 'full-body' : 'upper-body'}
        className="h-full w-full"
      >
        <defs>
          <mask id={maskId}>
            {/* White fills remain darkened by the overlay; black punches out the crystal-clear silhouette window */}
            <rect x="0" y="0" width="300" height="400" fill="white" />
            <path d={activePath} fill="black" />
          </mask>
        </defs>

        {/* Inverted dark translucent veil around the silhouette cutout */}
        <rect
          x="0"
          y="0"
          width="300"
          height="400"
          fill="rgba(16, 12, 10, 0.72)"
          mask={`url(#${maskId})`}
        />

        {/* Crisp glowing couture silhouette contour */}
        <path
          d={activePath}
          fill="none"
          stroke={glowStroke}
          strokeWidth={hasAmberWarning ? '2.2' : '1.8'}
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{ filter: glowShadow }}
        />

        {/* Minimal Atelier corner framing reticles */}
        <path
          d="M20 38 V20 H38 M262 20 H280 V38 M20 362 V380 H38 M262 380 H280 V362"
          fill="none"
          stroke={glowStroke}
          strokeWidth="1.35"
          strokeLinecap="round"
          opacity="0.72"
        />

        {/* Subtle waist, knee & ankle guides for full-body mode */}
        {isFullBody ? (
          <>
            <line
              x1="102"
              y1="204"
              x2="198"
              y2="204"
              stroke={glowStroke}
              strokeWidth="1"
              strokeDasharray="3 5"
              opacity="0.45"
            />
            <line
              x1="92"
              y1="292"
              x2="208"
              y2="292"
              stroke={glowStroke}
              strokeWidth="0.9"
              strokeDasharray="2 5"
              opacity="0.38"
            />
            <line
              x1="84"
              y1="372"
              x2="216"
              y2="372"
              stroke={glowStroke}
              strokeWidth="1.1"
              strokeDasharray="4 4"
              opacity="0.58"
            />
          </>
        ) : null}
      </svg>

      {/* Center Anywear Step-Back / Full-Body Ankle Gate pill */}
      {showStepBackPill ? (
        <div
          data-testid="anywear-step-back-pill"
          role="status"
          aria-live="polite"
          className="absolute inset-x-0 top-1/2 flex -translate-y-1/2 flex-col items-center gap-1.5 px-4 text-center"
        >
          <div className="inline-flex items-center gap-2 rounded-full border border-amber-400/75 bg-[#1C1410]/90 px-4 py-1.5 text-xs font-medium tracking-[0.05em] text-[#FBF7EF] shadow-[0_12px_36px_rgba(0,0,0,0.65)] backdrop-blur-md">
            <span
              aria-hidden="true"
              className="inline-flex h-2 w-2 animate-pulse rounded-full bg-amber-400"
            />
            <span>
              {framingWarning
                ? 'Step back · Lùi thêm 1–1.5m'
                : 'Step back · Lùi lại 1 bước'}
            </span>
          </div>
          {framingWarning || hint ? (
            <p className="max-w-[290px] rounded-xl border border-amber-400/35 bg-[#1C1410]/85 px-3 py-1 text-[10.5px] leading-snug text-amber-100 backdrop-blur-sm">
              {framingWarning || hint}
            </p>
          ) : null}
          {qualityWarning ? (
            <p
              data-testid="anywear-quality-warning-subpill"
              className="max-w-[290px] rounded-full border border-amber-400/45 bg-[#261A10]/90 px-3 py-0.5 text-[10px] text-amber-200 backdrop-blur-sm"
            >
              {qualityWarning}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Real-time Blur / Haze / Backlit Glare Quality Gate pill */}
      {showQualityPill && qualityWarning ? (
        <div
          data-testid="anywear-quality-warning-pill"
          role="status"
          aria-live="polite"
          className="absolute inset-x-0 top-1/2 flex -translate-y-1/2 flex-col items-center gap-1.5 px-4 text-center"
        >
          <div className="inline-flex items-center gap-2 rounded-full border border-amber-400/80 bg-[#261A10]/92 px-4 py-1.5 text-[11px] font-medium text-amber-100 shadow-[0_12px_36px_rgba(0,0,0,0.7)] backdrop-blur-md">
            <span
              aria-hidden="true"
              className="inline-flex h-2 w-2 animate-pulse rounded-full bg-amber-400"
            />
            <span>{qualityWarning}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
