'use client';

import { useState } from 'react';
import {
  FitPreference,
  YAME_CANONICAL_FIT_CODES,
  YAME_FIT_LABELS_VI,
  normalizeYaMeFitType,
  type SizeRecommendResponse,
  type YaMeFitCode,
} from '@atelier/contracts';

export type CanonicalSizeCode = 'XS' | 'S' | 'M' | 'L' | 'XL' | 'XXL';
export type BodyProfileFitPreference = 'SNUG' | 'TRUE_TO_SIZE' | 'RELAXED';
export type AnatomicalFitZoneName = 'shoulder' | 'chest' | 'waist' | 'hip';
export type AnatomicalFitStatus = 'TIGHT' | 'SNUG' | 'IDEAL' | 'RELAXED';
export type AnatomicalFitStatusVi =
  | 'CHẬT'
  | 'ÔM VỪA'
  | 'CHUẨN PHOM'
  | 'RỘNG THOẢI MÁI';

export const CANONICAL_SIZE_CODES: readonly CanonicalSizeCode[] = [
  'S',
  'M',
  'L',
  'XL',
  'XXL',
] as const;

const ALL_ACCEPTABLE_CANONICAL: readonly CanonicalSizeCode[] = [
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
] as const;

export const BODY_PROFILE_STORAGE_KEY = 'atelier_body_profile_v1';
export const BODY_PROFILE_UPDATED_EVENT = 'atelier:body-profile-updated';

export interface SharedBodyProfileV1 {
  heightCm: number;
  weightKg: number;
  chestCm?: number;
  /** Legacy DB/storage alias kept synced with `chestCm` for compatibility. */
  bustCm?: number;
  waistCm?: number;
  hipCm?: number;
  shoulderCm?: number;
  footLengthCm?: number;
  preferredFitCode?: YaMeFitCode;
  fitPreference: BodyProfileFitPreference;
  recommendedSize?: CanonicalSizeCode;
  recommendedWaistSize?: string;
  recommendedShoeSize?: string;
  updatedAt: number;
}

export interface AnatomicalFitZone {
  zone: AnatomicalFitZoneName;
  labelVi: 'Vai' | 'Ngực' | 'Eo' | 'Hông';
  status: AnatomicalFitStatus;
  statusVi: AnatomicalFitStatusVi;
  easeCm: number;
  bodyCm: number;
  garmentCm: number;
}

export type AllSizesFitZones = Partial<
  Record<CanonicalSizeCode, AnatomicalFitZone[]>
>;

export interface EstimatedBodyMeasurementsDto {
  bustCm: number;
  chestCm?: number;
  waistCm: number;
  hipCm: number;
  shoulderCm: number;
  interpolated: boolean;
  interpolatedFields?: string[];
}

export interface ExtendedSizeRecommendResponse extends SizeRecommendResponse {
  fitZones?: AnatomicalFitZone[];
  allSizesFitZones?: AllSizesFitZones;
  estimatedMeasurements?: EstimatedBodyMeasurementsDto;
  rationaleVi?: string;
  effectiveStretchLevel?: string;
}

export const BODY_FIT_PREFERENCE_OPTIONS: ReadonlyArray<{
  value: BodyProfileFitPreference;
  fitCode: YaMeFitCode;
  label: string;
  shortHint: string;
}> = [
  {
    value: 'SNUG',
    fitCode: 'F2_SLIM',
    label: 'F1–F2 · Ôm gọn (Athletic / Slim)',
    shortHint: 'Gọn vai ngực',
  },
  {
    value: 'TRUE_TO_SIZE',
    fitCode: 'F3_REGULAR',
    label: 'F3 · Suông chuẩn (Regular)',
    shortHint: 'Đứng phom nam giới Việt',
  },
  {
    value: 'RELAXED',
    fitCode: 'F4_LOOSE',
    label: 'F4–F5 · Rộng phóng khoáng (Boxy)',
    shortHint: 'Thoáng rộng dễ layer',
  },
];

export { YAME_CANONICAL_FIT_CODES, YAME_FIT_LABELS_VI, normalizeYaMeFitType };

export function recommendMensApparelSize(
  heightCm: number,
  weightKg: number,
  pref: BodyProfileFitPreference | YaMeFitCode = 'TRUE_TO_SIZE',
): CanonicalSizeCode {
  const score = Math.max(0, (weightKg - 54) / 8.5) * 0.72 + Math.max(0, (heightCm - 163) / 7) * 0.28;
  const shift = pref === 'RELAXED' || pref === 'F4_LOOSE' || pref === 'F5_BOXY_BAGGY' ? 0.35 : pref === 'SNUG' || pref === 'F1_ATHLETIC' || pref === 'F2_SLIM' ? -0.25 : 0;
  const idx = Math.max(0, Math.min(4, Math.round(score + shift)));
  return CANONICAL_SIZE_CODES[idx] ?? 'L';
}

export function recommendMensWaistSize(
  waistCm?: number | null,
  weightKg = 66,
): string {
  const estWaist = waistCm && waistCm >= 64 ? waistCm : 68 + Math.max(0, weightKg - 52) * 0.58;
  const size = Math.max(29, Math.min(36, Math.round(estWaist / 2.54)));
  return String(size);
}

export function recommendMensEuShoeSize(
  footLengthCm: number,
  dualSandal = false,
): string {
  const eu = Math.max(39, Math.min(45, Math.round((footLengthCm + 1.5) * 1.5)));
  if (!dualSandal) return String(eu);
  return eu <= 41 ? '40-41' : eu <= 43 ? '42-43' : '44-45';
}

export function mapProfileFitToApiFit(
  pref: BodyProfileFitPreference,
): FitPreference {
  if (pref === 'SNUG') return FitPreference.SLIM;
  if (pref === 'RELAXED') return FitPreference.RELAXED;
  return FitPreference.REGULAR;
}

export function mapApiFitToProfileFit(
  pref: FitPreference | string | undefined | null,
): BodyProfileFitPreference {
  if (pref === FitPreference.SLIM || pref === 'SNUG') return 'SNUG';
  if (pref === FitPreference.RELAXED || pref === 'RELAXED') return 'RELAXED';
  return 'TRUE_TO_SIZE';
}

export function isCanonicalSizeCode(
  value: unknown,
): value is CanonicalSizeCode {
  return (
    typeof value === 'string' &&
    (ALL_ACCEPTABLE_CANONICAL as readonly string[]).includes(value)
  );
}

export function loadSharedBodyProfile(): SharedBodyProfileV1 | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(BODY_PROFILE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SharedBodyProfileV1>;
    if (
      typeof parsed.heightCm !== 'number' ||
      !Number.isFinite(parsed.heightCm) ||
      typeof parsed.weightKg !== 'number' ||
      !Number.isFinite(parsed.weightKg)
    ) {
      return null;
    }
    const fitPreference: BodyProfileFitPreference =
      parsed.fitPreference === 'SNUG' ||
      parsed.fitPreference === 'RELAXED' ||
      parsed.fitPreference === 'TRUE_TO_SIZE'
        ? parsed.fitPreference
        : 'TRUE_TO_SIZE';
    const chest =
      typeof parsed.chestCm === 'number' && Number.isFinite(parsed.chestCm)
        ? parsed.chestCm
        : typeof parsed.bustCm === 'number' && Number.isFinite(parsed.bustCm)
          ? parsed.bustCm
          : undefined;

    return {
      heightCm: Math.round(parsed.heightCm),
      weightKg: Math.round(parsed.weightKg),
      ...(chest ? { chestCm: chest, bustCm: chest } : {}),
      ...(typeof parsed.waistCm === 'number' && Number.isFinite(parsed.waistCm)
        ? { waistCm: parsed.waistCm }
        : {}),
      ...(typeof parsed.hipCm === 'number' && Number.isFinite(parsed.hipCm)
        ? { hipCm: parsed.hipCm }
        : {}),
      ...(typeof parsed.footLengthCm === 'number' &&
      Number.isFinite(parsed.footLengthCm)
        ? { footLengthCm: parsed.footLengthCm }
        : {}),
      ...(parsed.preferredFitCode
        ? { preferredFitCode: normalizeYaMeFitType(parsed.preferredFitCode) }
        : {}),
      fitPreference,
      ...(isCanonicalSizeCode(parsed.recommendedSize)
        ? { recommendedSize: parsed.recommendedSize }
        : {}),
      ...(typeof parsed.recommendedWaistSize === 'string'
        ? { recommendedWaistSize: parsed.recommendedWaistSize }
        : {}),
      ...(typeof parsed.recommendedShoeSize === 'string'
        ? { recommendedShoeSize: parsed.recommendedShoeSize }
        : {}),
      updatedAt:
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveSharedBodyProfile(profile: SharedBodyProfileV1): void {
  if (typeof window === 'undefined') return;
  try {
    const chest = profile.chestCm ?? profile.bustCm;
    const normalized: SharedBodyProfileV1 = {
      ...profile,
      ...(chest ? { chestCm: chest, bustCm: chest } : {}),
      heightCm: Math.round(profile.heightCm),
      weightKg: Math.round(profile.weightKg),
      updatedAt: profile.updatedAt || Date.now(),
    };
    window.localStorage.setItem(
      BODY_PROFILE_STORAGE_KEY,
      JSON.stringify(normalized),
    );
    if (normalized.recommendedSize) {
      window.sessionStorage.setItem(
        'atelier_last_recommended_size',
        normalized.recommendedSize,
      );
    }
    window.dispatchEvent(
      new CustomEvent<SharedBodyProfileV1>(BODY_PROFILE_UPDATED_EVENT, {
        detail: normalized,
      }),
    );
  } catch {
    // Ignore private browsing quota errors
  }
}

export interface AnatomicalFitVisualizerProps {
  recommendedSize: CanonicalSizeCode;
  selectedSize: CanonicalSizeCode;
  onSelectSize?: (size: CanonicalSizeCode) => void;
  fitZones?: AnatomicalFitZone[];
  allSizesFitZones?: AllSizesFitZones;
  availableSizes?: ReadonlyArray<{
    sizeCode: CanonicalSizeCode;
    inStock: boolean;
  }>;
  estimatedMeasurements?: EstimatedBodyMeasurementsDto;
  rationaleVi?: string | null;
  crowdAdjusted?: boolean;
  crowdAdjustmentReason?: string | null;
  theme?: 'dark' | 'light';
  compact?: boolean;
  className?: string;
}

const ZONE_VISUAL_META: Record<
  AnatomicalFitStatus,
  {
    stroke: string;
    dotBg: string;
    pillDark: string;
    pillLight: string;
    barColor: string;
  }
> = {
  TIGHT: {
    stroke: '#C81E1E',
    dotBg: '#C81E1E',
    pillDark: 'border-[#EF4444]/45 bg-[#EF4444]/15 text-[#FCA5A5]',
    pillLight: 'border-[#C81E1E]/30 bg-[#FEF2F2] text-[#C81E1E]',
    barColor: '#C81E1E',
  },
  SNUG: {
    stroke: '#D97706',
    dotBg: '#D97706',
    pillDark: 'border-[#F59E0B]/45 bg-[#F59E0B]/15 text-[#FDE68A]',
    pillLight: 'border-[#D97706]/30 bg-[#FFFBEB] text-[#B45309]',
    barColor: '#D97706',
  },
  IDEAL: {
    stroke: '#15803D',
    dotBg: '#15803D',
    pillDark: 'border-[#22C55E]/45 bg-[#22C55E]/15 text-[#86EFAC]',
    pillLight: 'border-[#15803D]/30 bg-[#F0FDF4] text-[#15803D]',
    barColor: '#15803D',
  },
  RELAXED: {
    stroke: '#64748B',
    dotBg: '#64748B',
    pillDark: 'border-[#94A3B8]/45 bg-[#94A3B8]/15 text-[#CBD5E1]',
    pillLight: 'border-[#D4D4D0] bg-[#F6F6F5] text-[#475569]',
    barColor: '#64748B',
  },
};

const ZONE_SILHOUETTE_COORDS: Record<
  AnatomicalFitZoneName,
  { y: number; leftX: number; rightX: number; shortLabel: string }
> = {
  shoulder: { y: 62, leftX: 26, rightX: 114, shortLabel: 'Vai' },
  chest: { y: 108, leftX: 35, rightX: 105, shortLabel: 'Ngực' },
  waist: { y: 156, leftX: 40, rightX: 100, shortLabel: 'Lưng/Eo' },
  hip: { y: 202, leftX: 38, rightX: 102, shortLabel: 'Hông' },
};

function computeGaugePositionPct(zone: AnatomicalFitZone): number {
  const minEase = zone.zone === 'shoulder' ? -2.2 : -4.5;
  const maxEase = zone.zone === 'shoulder' ? 4.2 : 10.5;
  const ratio = (zone.easeCm - minEase) / (maxEase - minEase);
  return Math.max(5, Math.min(95, Math.round(ratio * 100)));
}

function formatSignedEase(easeCm: number): string {
  const rounded = Math.round(easeCm * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} cm`;
}

export function AnatomicalFitVisualizer({
  recommendedSize,
  selectedSize,
  onSelectSize,
  fitZones,
  allSizesFitZones,
  availableSizes,
  estimatedMeasurements,
  rationaleVi,
  crowdAdjusted = false,
  crowdAdjustmentReason = null,
  theme = 'dark',
  compact = false,
  className = '',
}: AnatomicalFitVisualizerProps) {
  const [hoveredZone, setHoveredZone] = useState<AnatomicalFitZoneName | null>(
    null,
  );

  const activeZones: AnatomicalFitZone[] =
    allSizesFitZones?.[selectedSize] ??
    fitZones ??
    allSizesFitZones?.[recommendedSize] ??
    [];

  if (activeZones.length === 0) {
    return null;
  }

  const isDark = theme === 'dark';
  const stockBySize = new Map<CanonicalSizeCode, boolean>();
  if (availableSizes) {
    for (const s of availableSizes) {
      stockBySize.set(s.sizeCode, s.inStock);
    }
  }
  const sizeLadder: readonly CanonicalSizeCode[] =
    availableSizes && availableSizes.length > 0
      ? availableSizes.map((s) => s.sizeCode)
      : CANONICAL_SIZE_CODES;

  const activeRationale =
    selectedSize === recommendedSize
      ? crowdAdjustmentReason || rationaleVi
      : `Đang mô phỏng độ vừa khi mặc Size ${selectedSize} (TryVibe đề xuất Size ${recommendedSize} cho vóc dáng nam giới của bạn).`;

  const estChest =
    estimatedMeasurements?.chestCm ?? estimatedMeasurements?.bustCm;

  return (
    <div
      data-testid="anatomical-fit-visualizer"
      data-selected-size={selectedSize}
      data-recommended-size={recommendedSize}
      className={`rounded-none border ${
        isDark
          ? 'border-[#27272A] bg-[#111111] text-[#FFFFFF]'
          : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111]'
      } ${compact ? 'p-2.5' : 'p-4 sm:p-5'} ${className}`}
    >
      <div
        className={`flex flex-wrap items-center justify-between gap-2 border-b ${
          isDark ? 'border-[#27272A]' : 'border-[#E5E5E3]'
        } ${compact ? 'pb-2' : 'pb-2.5'}`}
      >
        <div>
          <p
            className={`text-[10px] font-semibold tracking-[0.14em] uppercase ${
              isDark ? 'text-[#A1A1AA]' : 'text-[#666660]'
            }`}
          >
            Mô phỏng 4 vùng phom Nam · Vai · Ngực · Lưng · Hông
          </p>
          {!compact ? (
            <p
              className={`mt-0.5 text-[11px] ${
                isDark ? 'text-[#A1A1AA]' : 'text-[#666660]'
              }`}
            >
              Chuyển cỡ S–XXL để kiểm tra độ thoải mái từng vùng cơ thể
            </p>
          ) : null}
        </div>

        <div
          role="group"
          aria-label="Chọn cỡ mô phỏng độ vừa 4 vùng"
          className="flex flex-wrap items-center gap-1"
        >
          {sizeLadder.map((code) => {
            const isSelected = code === selectedSize;
            const isRecommended = code === recommendedSize;
            const inStock = stockBySize.has(code) ? stockBySize.get(code)! : true;
            return (
              <button
                key={code}
                type="button"
                data-testid={`fit-visualizer-size-${code}`}
                aria-pressed={isSelected}
                onClick={() => onSelectSize?.(code)}
                className={`relative cursor-pointer rounded-none border px-2.5 py-0.5 font-mono text-[10.5px] font-medium transition-all ${
                  isSelected
                    ? isDark
                      ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#111111]'
                      : 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                    : isDark
                      ? 'border-[#27272A] bg-[#18181B] text-[#E5E5E3] hover:border-[#FFFFFF]'
                      : 'border-[#CCCCCC] bg-[#FFFFFF] text-[#202020] hover:border-[#111111]'
                } ${!inStock ? 'opacity-50' : ''}`}
                title={
                  isRecommended
                    ? `Size ${code} · Khuyên dùng theo số đo của bạn`
                    : `Mô phỏng Size ${code}`
                }
              >
                {code}
                {isRecommended ? (
                  <span
                    aria-label="Khuyên dùng"
                    className={`ml-1 inline-block text-[8px] ${
                      isSelected
                        ? isDark
                          ? 'text-[#15803D]'
                          : 'text-[#FFDE59]'
                        : 'text-[#15803D]'
                    }`}
                  >
                    ●
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {activeRationale ? (
        <div
          data-testid="fit-visualizer-rationale"
          className={`${compact ? 'mt-2 px-2.5 py-1.5 text-[10.5px]' : 'mt-2.5 px-3 py-2 text-[11px]'} rounded-none border leading-snug ${
            crowdAdjusted && selectedSize === recommendedSize
              ? isDark
                ? 'border-[#22C55E]/40 bg-[#18181B] text-[#E5E5E3]'
                : 'border-[#15803D]/30 bg-[#F0FDF4] text-[#111111]'
              : isDark
                ? 'border-[#27272A] bg-[#18181B] text-[#D4D4D0]'
                : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#666660]'
          }`}
        >
          {crowdAdjusted && selectedSize === recommendedSize ? (
            <span
              className={`mr-1.5 inline-block rounded-none px-2 py-0.5 text-[9px] font-semibold tracking-[0.1em] uppercase ${
                isDark
                  ? 'bg-[#FFFFFF] text-[#111111]'
                  : 'bg-[#15803D] text-[#FFFFFF]'
              }`}
            >
              Hiệu chỉnh cộng đồng
            </span>
          ) : null}
          <span>{activeRationale}</span>
        </div>
      ) : null}

      <div
        className={`grid items-center gap-2.5 ${
          compact
            ? 'mt-2 grid-cols-[84px_1fr]'
            : 'mt-3 grid-cols-[108px_1fr] sm:grid-cols-[124px_1fr] sm:gap-3'
        }`}
      >
        {/* Athletic Male Torso Contour */}
        <div
          className={`relative flex flex-col items-center justify-center rounded-none border p-2 ${
            isDark
              ? 'border-[#27272A] bg-[#18181B]'
              : 'border-[#E5E5E3] bg-[#F6F6F5]'
          }`}
        >
          <svg
            viewBox="0 0 140 250"
            role="img"
            aria-label={`Sơ đồ phom dáng Nam 4 vùng Size ${selectedSize}`}
            className={compact ? 'h-[156px] w-[76px]' : 'h-[198px] w-[98px]'}
          >
            <line
              x1="70"
              y1="18"
              x2="70"
              y2="238"
              stroke={isDark ? '#71717A' : '#A1A1AA'}
              strokeOpacity="0.35"
              strokeDasharray="3 4"
              strokeWidth="1"
            />
            <path
              d="M57 24 C57 18 83 18 83 24 L83 39 C83 45 96 50 114 58 C118 60 119 67 116 78 L106 110 C103 126 100 142 100 156 C100 172 102 188 102 204 L100 240 L40 240 L38 204 C38 188 40 172 40 156 C40 142 37 126 34 110 L24 78 C21 67 22 60 26 58 C44 50 57 45 57 39 Z"
              fill={isDark ? '#27272A' : '#FFFFFF'}
              stroke={isDark ? '#A1A1AA' : '#111111'}
              strokeOpacity="0.5"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />
            <path
              d="M55 43 Q70 52 85 43"
              fill="none"
              stroke={isDark ? '#A1A1AA' : '#666660'}
              strokeOpacity="0.45"
              strokeWidth="1.1"
            />
            {activeZones.map((zone) => {
              const coord = ZONE_SILHOUETTE_COORDS[zone.zone];
              const visual = ZONE_VISUAL_META[zone.status];
              const isHighlighted = hoveredZone === zone.zone;
              return (
                <g key={zone.zone}>
                  <line
                    x1={coord.leftX}
                    y1={coord.y}
                    x2={coord.rightX}
                    y2={coord.y}
                    stroke={visual.stroke}
                    strokeWidth={isHighlighted ? 2.6 : 1.8}
                    strokeOpacity={isHighlighted ? 1 : 0.85}
                    strokeDasharray={zone.status === 'RELAXED' ? '4 2.5' : undefined}
                  />
                  <circle
                    cx={coord.leftX}
                    cy={coord.y}
                    r={isHighlighted ? 4.2 : 3}
                    fill={visual.dotBg}
                  />
                  <circle
                    cx={coord.rightX}
                    cy={coord.y}
                    r={isHighlighted ? 4.2 : 3}
                    fill={visual.dotBg}
                  />
                  <text
                    x="70"
                    y={coord.y - 5}
                    textAnchor="middle"
                    fill={isDark ? '#FFFFFF' : '#111111'}
                    fillOpacity={isHighlighted ? 1 : 0.8}
                    fontSize="8.5"
                    fontWeight="600"
                    letterSpacing="0.06em"
                  >
                    {coord.shortLabel.toUpperCase()}
                  </text>
                </g>
              );
            })}
          </svg>
          <span
            className={`mt-1 rounded-none px-2 py-0.5 font-mono text-[9.5px] font-semibold ${
              isDark
                ? 'bg-[#FFFFFF] text-[#111111]'
                : 'bg-[#1C2024] text-[#FFFFFF]'
            }`}
          >
            Size {selectedSize}
          </span>
        </div>

        <div className={compact ? 'space-y-1.5' : 'space-y-2.5'}>
          {activeZones.map((zone) => {
            const visual = ZONE_VISUAL_META[zone.status];
            const gaugePct = computeGaugePositionPct(zone);
            return (
              <div
                key={zone.zone}
                data-testid={`fit-zone-${zone.zone}`}
                data-fit-status={zone.status}
                onMouseEnter={() => setHoveredZone(zone.zone)}
                onMouseLeave={() => setHoveredZone(null)}
                className={`rounded-none border transition-colors ${
                  compact ? 'px-2.5 py-1' : 'px-3 py-2'
                } ${
                  hoveredZone === zone.zone
                    ? isDark
                      ? 'border-[#FFFFFF]/40 bg-[#27272A]'
                      : 'border-[#111111] bg-[#F6F6F5]'
                    : isDark
                      ? 'border-[#27272A] bg-[#18181B]'
                      : 'border-[#E5E5E3] bg-[#FFFFFF]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: visual.dotBg }}
                      aria-hidden="true"
                    />
                    <span
                      className={`font-medium ${
                        compact ? 'text-[11px]' : 'text-xs'
                      }`}
                    >
                      {zone.labelVi}
                    </span>
                    <span
                      data-testid={`fit-zone-ease-${zone.zone}`}
                      className={`font-mono tabular-nums ${
                        compact ? 'text-[10px]' : 'text-[11px]'
                      } ${isDark ? 'text-[#D4D4D0]' : 'text-[#666660]'}`}
                    >
                      {formatSignedEase(zone.easeCm)}
                    </span>
                  </div>

                  <span
                    data-testid={`fit-zone-status-${zone.zone}`}
                    className={`rounded-none border px-2 py-0.5 text-[9px] font-semibold tracking-[0.06em] uppercase ${
                      isDark ? visual.pillDark : visual.pillLight
                    }`}
                  >
                    {zone.statusVi}
                  </span>
                </div>

                <div
                  className={`relative w-full overflow-hidden rounded-none ${
                    isDark ? 'bg-[#27272A]' : 'bg-[#E5E5E3]'
                  } ${compact ? 'mt-1 h-1.5' : 'mt-1.5 h-2'}`}
                >
                  <div
                    className={`absolute top-0 bottom-0 left-[38%] w-[34%] ${
                      isDark ? 'bg-[#22C55E]/25' : 'bg-[#15803D]/15'
                    }`}
                  />
                  <div
                    className="absolute top-0 bottom-0 left-0 overflow-hidden rounded-none transition-[width,background-color] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]"
                    style={{
                      width: `${gaugePct}%`,
                      backgroundColor: visual.barColor,
                    }}
                  >
                    <span
                      aria-hidden="true"
                      className="telemetry-anim telemetry-sheen opacity-60"
                    />
                  </div>
                </div>

                <div
                  className={`${compact ? 'mt-0.5' : 'mt-1'} flex items-center justify-between font-mono text-[9.5px] tabular-nums ${
                    isDark ? 'text-[#A1A1AA]' : 'text-[#666660]'
                  }`}
                >
                  <span>Cơ thể {zone.bodyCm}cm</span>
                  <span>Thông số áo {zone.garmentCm}cm</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {estimatedMeasurements?.interpolated ? (
        <p
          className={`${compact ? 'mt-1.5 leading-snug' : 'mt-2.5 leading-relaxed'} text-[10px] ${
            isDark ? 'text-[#A1A1AA]' : 'text-[#666660]'
          }`}
        >
          Số đo nam giới ước tính từ chiều cao &amp; cân nặng (Ngực ~
          {estChest} · Lưng quần ~{estimatedMeasurements.waistCm} · Hông ~
          {estimatedMeasurements.hipCm}cm). Nhập thêm vòng ngực/lưng quần nếu
          muốn tinh chỉnh sâu hơn.
        </p>
      ) : null}
    </div>
  );
}
