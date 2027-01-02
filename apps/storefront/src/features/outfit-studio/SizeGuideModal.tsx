'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import { FitPreference } from '@atelier/contracts';
import { useScrollLock } from '@atelier/motion-kit';

export type StudioRecommendedSize = 'XS' | 'S' | 'M' | 'L' | 'XL' | 'XXL';

export interface StudioSizeProfile {
  heightCm: number;
  weightKg: number;
  chestCm?: number;
  /** Retained alias synced with `chestCm` for existing storage/spec callers. */
  bustCm: number;
  waistCm: number;
  hipCm: number;
  fitPreference: FitPreference;
  recommendedSize: StudioRecommendedSize;
  updatedAt: string;
}

export const STUDIO_SIZE_PROFILE_STORAGE_KEY = 'atelier_studio_size_profile_v1';

const ORDERED_SIZES: StudioRecommendedSize[] = ['S', 'M', 'L', 'XL', 'XXL'];

const MENS_SIZE_BANDS: Array<{
  size: StudioRecommendedSize;
  heightRange: string;
  weightRange: string;
  waistPants: string;
  chest: number;
  waist: number;
  hip: number;
  weightMid: number;
  heightMid: number;
}> = [
  { size: 'S', heightRange: '160–167', weightRange: '52–60', waistPants: '29–30', chest: 90, waist: 74, hip: 90, weightMid: 56, heightMid: 163.5 },
  { size: 'M', heightRange: '165–172', weightRange: '60–67', waistPants: '30–31', chest: 95, waist: 78, hip: 94, weightMid: 63.5, heightMid: 168.5 },
  { size: 'L', heightRange: '170–177', weightRange: '67–75', waistPants: '31–32', chest: 100, waist: 83, hip: 98, weightMid: 71, heightMid: 173.5 },
  { size: 'XL', heightRange: '175–182', weightRange: '75–84', waistPants: '33–34', chest: 105, waist: 88, hip: 103, weightMid: 79.5, heightMid: 178.5 },
  { size: 'XXL', heightRange: '178–188', weightRange: '84–96', waistPants: '35–36', chest: 111, waist: 94, hip: 108, weightMid: 90, heightMid: 183 },
];

const FIT_OPTIONS: Array<{
  value: FitPreference;
  label: string;
  hint: string;
}> = [
  { value: FitPreference.SLIM, label: 'F1–F2 · Ôm gọn (Slim)', hint: 'Gọn vai ngực & lưng quần' },
  { value: FitPreference.REGULAR, label: 'F3 · Suông chuẩn (Regular)', hint: 'Chuẩn phom nam giới Việt' },
  { value: FitPreference.RELAXED, label: 'F4–F5 · Rộng thoải mái (Boxy)', hint: 'Phóng khoáng dễ phối lớp' },
];

export function computeRecommendedStudioSize(input: {
  heightCm: number;
  weightKg: number;
  chestCm?: number;
  bustCm?: number;
  waistCm: number;
  hipCm: number;
  fitPreference: FitPreference;
}): {
  recommendedSize: StudioRecommendedSize;
  fitNote: string;
} {
  const chestVal = input.chestCm ?? input.bustCm ?? 96;
  let bestIdx = 2;
  let bestDistance = Number.POSITIVE_INFINITY;

  MENS_SIZE_BANDS.forEach((band, idx) => {
    const dWeight = Math.abs(input.weightKg - band.weightMid) / 7.5;
    const dHeight = Math.abs(input.heightCm - band.heightMid) / 9;
    const dChest = Math.abs(chestVal - band.chest) / 5.0;
    const dWaist = Math.abs(input.waistCm - band.waist) / 4.8;
    const dHip = Math.abs(input.hipCm - band.hip) / 5.5;
    const weightedDist =
      dWeight * 0.34 + dChest * 0.24 + dWaist * 0.22 + dHeight * 0.12 + dHip * 0.08;
    if (weightedDist < bestDistance) {
      bestDistance = weightedDist;
      bestIdx = idx;
    }
  });

  if (input.fitPreference === FitPreference.RELAXED && bestIdx < ORDERED_SIZES.length - 1) {
    const band = MENS_SIZE_BANDS[bestIdx]!;
    if (input.waistCm >= band.waist + 1 || chestVal >= band.chest + 1 || input.weightKg >= band.weightMid + 2) {
      bestIdx += 1;
    }
  } else if (input.fitPreference === FitPreference.SLIM && bestIdx > 0) {
    const band = MENS_SIZE_BANDS[bestIdx]!;
    if (input.waistCm <= band.waist - 1 && chestVal <= band.chest - 1) {
      bestIdx -= 1;
    }
  }

  const recommendedSize = ORDERED_SIZES[bestIdx] ?? 'L';
  const band = MENS_SIZE_BANDS[bestIdx]!;
  const fitNote = `Size ${recommendedSize} (Quần ${band.waistPants}) cân đối với vòng ngực ~${band.chest} cm và lưng quần ~${band.waist} cm theo chuẩn phom Nam TryVibe.`;

  return { recommendedSize, fitNote };
}

export function loadSavedStudioSizeProfile(): StudioSizeProfile | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(STUDIO_SIZE_PROFILE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StudioSizeProfile>;
    if (
      typeof parsed.heightCm === 'number' &&
      typeof parsed.weightKg === 'number' &&
      typeof parsed.recommendedSize === 'string'
    ) {
      const chest =
        typeof parsed.chestCm === 'number'
          ? parsed.chestCm
          : typeof parsed.bustCm === 'number'
            ? parsed.bustCm
            : 96;
      return {
        heightCm: parsed.heightCm,
        weightKg: parsed.weightKg,
        chestCm: chest,
        bustCm: chest,
        waistCm: typeof parsed.waistCm === 'number' ? parsed.waistCm : 80,
        hipCm: typeof parsed.hipCm === 'number' ? parsed.hipCm : 95,
        fitPreference:
          parsed.fitPreference === FitPreference.SLIM ||
          parsed.fitPreference === FitPreference.RELAXED
            ? parsed.fitPreference
            : FitPreference.REGULAR,
        recommendedSize: (['XS', ...ORDERED_SIZES].includes(parsed.recommendedSize)
          ? parsed.recommendedSize
          : 'L') as StudioRecommendedSize,
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
    }
  } catch {
    // Ignore storage read failures
  }
  return null;
}

export function saveStudioSizeProfile(profile: StudioSizeProfile): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      STUDIO_SIZE_PROFILE_STORAGE_KEY,
      JSON.stringify(profile),
    );
  } catch {
    // Ignore quota/private browsing failures
  }
}

export interface SizeGuideModalProps {
  open: boolean;
  initialProfile: StudioSizeProfile | null;
  onClose: () => void;
  onSaveProfile: (profile: StudioSizeProfile) => void;
}

export function SizeGuideModal({
  open,
  initialProfile,
  onClose,
  onSaveProfile,
}: SizeGuideModalProps) {
  useScrollLock(open);
  const titleId = useId();

  const [heightCm, setHeightCm] = useState(initialProfile?.heightCm ?? 172);
  const [weightKg, setWeightKg] = useState(initialProfile?.weightKg ?? 66);
  const [chestCm, setChestCm] = useState(
    initialProfile?.chestCm ?? initialProfile?.bustCm ?? 96,
  );
  const [waistCm, setWaistCm] = useState(initialProfile?.waistCm ?? 80);
  const [hipCm, setHipCm] = useState(initialProfile?.hipCm ?? 95);
  const [fitPreference, setFitPreference] = useState<FitPreference>(
    initialProfile?.fitPreference ?? FitPreference.REGULAR,
  );

  useEffect(() => {
    if (!open || !initialProfile) return;
    setHeightCm(initialProfile.heightCm);
    setWeightKg(initialProfile.weightKg);
    setChestCm(initialProfile.chestCm ?? initialProfile.bustCm);
    setWaistCm(initialProfile.waistCm);
    setHipCm(initialProfile.hipCm);
    setFitPreference(initialProfile.fitPreference);
  }, [open, initialProfile]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const computation = useMemo(
    () =>
      computeRecommendedStudioSize({
        heightCm,
        weightKg,
        chestCm,
        waistCm,
        hipCm,
        fitPreference,
      }),
    [heightCm, weightKg, chestCm, waistCm, hipCm, fitPreference],
  );

  if (!open) return null;

  const handleConfirm = () => {
    const nextProfile: StudioSizeProfile = {
      heightCm,
      weightKg,
      chestCm,
      bustCm: chestCm,
      waistCm,
      hipCm,
      fitPreference,
      recommendedSize: computation.recommendedSize,
      updatedAt: new Date().toISOString(),
    };
    saveStudioSizeProfile(nextProfile);
    onSaveProfile(nextProfile);
    onClose();
  };

  return (
    <div
      data-testid="size-guide-modal"
      data-lenis-prevent=""
      className="fixed inset-0 z-[115] flex items-center justify-center p-4 sm:p-6"
    >
      <div
        className="absolute inset-0 bg-black/65"
        onClick={onClose}
        aria-hidden="true"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative z-10 flex max-h-[90svh] w-full max-w-[680px] flex-col overflow-hidden rounded-none border border-[#E5E5E5] bg-[#FFFFFF] text-[#111111]"
      >
        <header className="flex items-start justify-between gap-4 border-b border-[#EEEEEE] px-6 py-5">
          <div>
            <p className="text-[11px] font-semibold tracking-[0.16em] uppercase text-[#666660]">
              Hồ Sơ Số Đo Nam · TryVibe Fashion Store
            </p>
            <h3 id={titleId} className="mt-1 text-2xl font-medium text-[#000000]">
              Đo phom Nam F1–F5 &amp; quy đổi Size S–XXL / 29–36
            </h3>
          </div>
          <button
            type="button"
            data-testid="size-guide-close-btn"
            onClick={onClose}
            aria-label="Đóng hồ sơ số đo"
            className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-none border border-[#CCCCCC] text-lg text-[#202020] hover:border-[#111111]"
          >
            ×
          </button>
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5" data-lenis-prevent="">
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-none bg-[#1C2024] px-5 py-4 text-[#FFFFFF]">
            <div>
              <p className="text-[10px] tracking-[0.18em] uppercase text-[#FFFFFF]/75">
                Kích cỡ khuyến nghị cho bộ phối Nam
              </p>
              <p
                data-testid="size-guide-recommended"
                className="mt-0.5 text-3xl font-bold text-[#FFFFFF]"
              >
                Size {computation.recommendedSize}
              </p>
            </div>
            <p className="max-w-[340px] text-xs leading-relaxed text-[#FFFFFF]/85">
              {computation.fitNote}
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="rounded-none border border-[#E5E5E5] bg-[#FCFCFC] p-4">
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="studio-size-height" className="font-medium uppercase text-[#666660]">
                  Chiều cao
                </label>
                <span className="font-mono text-sm font-semibold tabular-nums text-[#111111]">
                  {heightCm} cm
                </span>
              </div>
              <input
                id="studio-size-height"
                type="range"
                min={155}
                max={195}
                value={heightCm}
                onChange={(e) => setHeightCm(Number(e.target.value))}
                className="mt-2.5 w-full accent-[#1C2024]"
              />
            </div>

            <div className="rounded-none border border-[#E5E5E5] bg-[#FCFCFC] p-4">
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="studio-size-weight" className="font-medium uppercase text-[#666660]">
                  Cân nặng
                </label>
                <span className="font-mono text-sm font-semibold tabular-nums text-[#111111]">
                  {weightKg} kg
                </span>
              </div>
              <input
                id="studio-size-weight"
                type="range"
                min={48}
                max={105}
                value={weightKg}
                onChange={(e) => setWeightKg(Number(e.target.value))}
                className="mt-2.5 w-full accent-[#1C2024]"
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <label className="block rounded-none border border-[#E5E5E5] bg-[#FCFCFC] p-3">
              <span className="block text-[10px] font-medium uppercase text-[#666660]">
                Vòng ngực (cm)
              </span>
              <input
                type="number"
                min={78}
                max={130}
                value={chestCm}
                onChange={(e) =>
                  setChestCm(Math.max(78, Math.min(130, Number(e.target.value) || 96)))
                }
                className="mt-1.5 w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-sm tabular-nums text-[#111111] outline-none focus:border-[#111111]"
              />
            </label>

            <label className="block rounded-none border border-[#E5E5E5] bg-[#FCFCFC] p-3">
              <span className="block text-[10px] font-medium uppercase text-[#666660]">
                Lưng quần (cm)
              </span>
              <input
                type="number"
                min={64}
                max={115}
                value={waistCm}
                onChange={(e) =>
                  setWaistCm(Math.max(64, Math.min(115, Number(e.target.value) || 80)))
                }
                className="mt-1.5 w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-sm tabular-nums text-[#111111] outline-none focus:border-[#111111]"
              />
            </label>

            <label className="block rounded-none border border-[#E5E5E5] bg-[#FCFCFC] p-3">
              <span className="block text-[10px] font-medium uppercase text-[#666660]">
                Vòng hông (cm)
              </span>
              <input
                type="number"
                min={80}
                max={130}
                value={hipCm}
                onChange={(e) =>
                  setHipCm(Math.max(80, Math.min(130, Number(e.target.value) || 95)))
                }
                className="mt-1.5 w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-sm tabular-nums text-[#111111] outline-none focus:border-[#111111]"
              />
            </label>
          </div>

          <div>
            <p className="text-[11px] font-medium uppercase text-[#666660]">
              Gu phom dáng Nam (F1–F5)
            </p>
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              {FIT_OPTIONS.map((opt) => {
                const active = fitPreference === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setFitPreference(opt.value)}
                    className={`cursor-pointer rounded-none border px-3 py-2.5 text-left transition-colors ${
                      active
                        ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                        : 'border-[#CCCCCC] bg-[#FFFFFF] text-[#202020] hover:border-[#111111]'
                    }`}
                  >
                    <span className="block text-xs font-medium">{opt.label}</span>
                    <span
                      className={`mt-0.5 block text-[10px] ${
                        active ? 'text-[#FFFFFF]/80' : 'text-[#666660]'
                      }`}
                    >
                      {opt.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="overflow-x-auto w-full rounded-none border border-[#E5E5E5] bg-[#FFFFFF]">
            <table className="w-full min-w-[480px] text-left text-xs">
              <thead className="border-b border-[#E5E5E5] bg-[#F5F5F5] text-[10px] uppercase text-[#666660]">
                <tr>
                  <th className="whitespace-nowrap px-3 py-2">Size Áo</th>
                  <th className="whitespace-nowrap px-3 py-2">Size Quần</th>
                  <th className="whitespace-nowrap px-3 py-2">Cao (cm)</th>
                  <th className="whitespace-nowrap px-3 py-2">Nặng (kg)</th>
                  <th className="whitespace-nowrap px-3 py-2">Ngực</th>
                  <th className="whitespace-nowrap px-3 py-2">Lưng</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EEEEEE] font-mono text-[11px] tabular-nums">
                {MENS_SIZE_BANDS.map((row) => {
                  const isRec = row.size === computation.recommendedSize;
                  return (
                    <tr
                      key={row.size}
                      className={
                        isRec
                          ? 'bg-[#F4F4F4] font-semibold text-[#111111]'
                          : 'text-[#666660]'
                      }
                    >
                      <td className="whitespace-nowrap px-3 py-2 font-sans font-semibold">
                        {row.size} {isRec ? '●' : ''}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                        {row.waistPants}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                        {row.heightRange}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                        {row.weightRange}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                        {row.chest}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                        {row.waist}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[#EEEEEE] bg-[#FCFCFC] px-6 py-4">
          <p className="text-[12px] text-[#666660]">
            Lưu hồ sơ để Studio tự động chọn Size{' '}
            <strong className="text-[#111111]">{computation.recommendedSize}</strong>.
          </p>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="h-[40px] cursor-pointer rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-4 text-[12px] font-medium text-[#202020] hover:border-[#111111]"
            >
              Đóng
            </button>
            <button
              type="button"
              data-testid="size-guide-save-btn"
              onClick={handleConfirm}
              className="h-[40px] cursor-pointer rounded-none bg-[#1C2024] px-5 text-[12px] font-medium text-[#FFFFFF] hover:bg-[#000000]"
            >
              Lưu hồ sơ · Size {computation.recommendedSize}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
