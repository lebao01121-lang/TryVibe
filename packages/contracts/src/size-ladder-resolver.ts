import type { SizeChartDto, SizeMeasurementRow } from './catalog';

export const ALPHA_SIZE_LADDER = [
  'XXS',
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  '3XL',
] as const;

export const MENS_ALPHA_SIZE_LADDER = ['S', 'M', 'L', 'XL', 'XXL'] as const;

export const NUMERIC_WAIST_SIZE_LADDER = [
  '26',
  '27',
  '28',
  '29',
  '30',
  '31',
  '32',
  '33',
  '34',
  '35',
  '36',
] as const;

export const MENS_WAIST_SIZE_LADDER = [
  '28',
  '29',
  '30',
  '31',
  '32',
  '33',
  '34',
  '35',
  '36',
] as const;

export const EU_SHOE_SIZE_LADDER = [
  '38',
  '39',
  '40',
  '41',
  '42',
  '43',
  '44',
  '45',
] as const;

export const DUAL_SANDAL_SIZE_LADDER = [
  '38-39',
  '40-41',
  '42-43',
  '44-45',
] as const;

export const PERFUME_VOLUME_LADDER = ['8ML', '10ML', '50ML', '100ML'] as const;

export const COMBO_PACK_LADDER = ['COMBO_3', 'COMBO_5'] as const;

export const FREESIZE_CODE = 'FREESIZE' as const;

export type SizeLadderDirection = 'LARGER' | 'SMALLER' | 'EXACT';

export type SizeLadderResolutionStatus =
  | 'RESOLVED'
  | 'FREESIZE_NO_STEPS'
  | 'BOUNDARY_MIN_REACHED'
  | 'BOUNDARY_MAX_REACHED'
  | 'UNRECOGNIZED_SIZE';

export interface ResolveSizeStepInput {
  currentSize: string | null | undefined;
  direction: SizeLadderDirection;
  stepCount?: 1 | 2;
  explicitTargetSize?: string | null;
  availableSizes?: readonly string[];
}

export interface ResolveSizeStepResult {
  status: SizeLadderResolutionStatus;
  normalizedCurrentSize: string | null;
  targetSize: string | null;
  isFreeSize: boolean;
  boundaryReached: 'MIN' | 'MAX' | null;
  stepDelta: number;
  sortedLadder: string[];
  alternativeCandidateSizes: string[];
  explanationVi: string;
}

export interface SizeMeasurementProfile {
  heightCm?: number | null;
  weightKg?: number | null;
  chestCm?: number | null;
  bustCm?: number | null;
  waistCm?: number | null;
  hipCm?: number | null;
  footLengthCm?: number | null;
}

export interface SizeChartRowLike {
  sizeCode: string;
  heightMinCm?: number | null;
  heightMaxCm?: number | null;
  weightMinKg?: number | null;
  weightMaxKg?: number | null;
  chestCm?: number | null;
  bustCm?: number | null;
  chestMinCm?: number | null;
  chestMaxCm?: number | null;
  waistCm?: number | null;
  waistMinCm?: number | null;
  waistMaxCm?: number | null;
  hipCm?: number | null;
  hipMinCm?: number | null;
  hipMaxCm?: number | null;
  footLengthCm?: number | null;
  footLengthMinCm?: number | null;
  footLengthMaxCm?: number | null;
}

export type SizeChartInput =
  | Pick<SizeChartDto, 'rows'>
  | { rows: readonly SizeChartRowLike[] }
  | readonly SizeMeasurementRow[]
  | readonly SizeChartRowLike[]
  | null
  | undefined;

export interface RecommendSizeByMeasurementsResult {
  status: SizeLadderResolutionStatus;
  matched: boolean;
  matchedByChart: boolean;
  recommendedSize: string | null;
  targetSize: string | null;
  normalizedCurrentSize: string | null;
  isFreeSize: boolean;
  boundaryReached: 'MIN' | 'MAX' | null;
  fitComplaintApplied: boolean;
  confidence: number;
  sortedLadder: string[];
  alternativeSizes: string[];
  explanationVi: string;
}

const ALPHA_RANK_MAP: ReadonlyMap<string, number> = new Map(
  ALPHA_SIZE_LADDER.map((code, idx) => [code, idx]),
);

const NUMERIC_WAIST_SET: ReadonlySet<string> = new Set(NUMERIC_WAIST_SIZE_LADDER);
const EU_SHOE_SET: ReadonlySet<string> = new Set(EU_SHOE_SIZE_LADDER);
const DUAL_SANDAL_RANK_MAP: ReadonlyMap<string, number> = new Map(
  DUAL_SANDAL_SIZE_LADDER.map((code, idx) => [code, idx]),
);
const PERFUME_VOLUME_SET: ReadonlySet<string> = new Set(PERFUME_VOLUME_LADDER);
const COMBO_PACK_SET: ReadonlySet<string> = new Set(COMBO_PACK_LADDER);

const FREESIZE_ALIAS_SET: ReadonlySet<string> = new Set([
  'FREESIZE',
  'FREE',
  'FS',
  'ONESIZE',
  'OS',
  'F',
]);

const ALPHA_ALIAS_MAP: Readonly<Record<string, string>> = {
  '2XS': 'XXS',
  XXS: 'XXS',
  XS: 'XS',
  EXTRASMALL: 'XS',
  S: 'S',
  SMALL: 'S',
  M: 'M',
  MEDIUM: 'M',
  L: 'L',
  LARGE: 'L',
  XL: 'XL',
  '1XL': 'XL',
  EXTRALARGE: 'XL',
  XXL: 'XXL',
  '2XL': 'XXL',
  '3XL': '3XL',
  XXXL: '3XL',
  '4XL': '4XL',
  XXXXL: '4XL',
};

function stripDiacriticsUpper(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'D')
    .toUpperCase();
}

/**
 * Normalizes raw Vietnamese/English size labels into canonical TryVibe codes:
 * e.g. `"Size M"` -> `"M"`, `"2XL"` -> `"XXL"`, `"3XL"` -> `"3XL"`,
 * `"FS"` / `"One Size"` / `"Free Size"` -> `"FREESIZE"`, `"Size 29"` / `"W29"` -> `"29"`.
 */
export function normalizeSizeCode(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }

  const stripped = stripDiacriticsUpper(raw)
    .replace(/^(?:SIZE|CO|SZ|KICH\s*CO|KICH\s*THUOC)\b\s*[:#-]?\s*/i, '')
    .replace(/[()[\].,]/g, ' ')
    .trim();

  if (!stripped) {
    return '';
  }

  // Dual-size sandals (e.g. "40-41", "40 / 41", "EU 42-43")
  const dualSandalMatch = /^(?:EU\s*)?(38|39|40|41|42|43|44)\s*[/\-_]\s*(39|40|41|42|43|44|45)$/.exec(
    stripped,
  );
  if (dualSandalMatch) {
    const candidate = `${dualSandalMatch[1]}-${dualSandalMatch[2]}`;
    if (DUAL_SANDAL_RANK_MAP.has(candidate)) {
      return candidate;
    }
  }

  // Multi-pack combo (e.g. "COMBO_3", "Combo 3", "Pack 5", "Combo 3 đôi")
  const comboMatch = /^(?:COMBO|PACK)[\s_-]*([35])(?:\s*(?:DOI|CAI|CHIEC|QUAN|VO|TAT))?$/.exec(
    stripped,
  );
  if (comboMatch) {
    return `COMBO_${comboMatch[1]}`;
  }

  const compact = stripped.replace(/[\s_-]+/g, '');

  if (FREESIZE_ALIAS_SET.has(compact)) {
    return FREESIZE_CODE;
  }

  if (ALPHA_ALIAS_MAP[compact]) {
    return ALPHA_ALIAS_MAP[compact];
  }

  // Perfume volume (e.g. "8ml", "8 ML", "50ml", "100ML")
  const volumeMatch = /^(\d{1,3})ML$/.exec(compact);
  if (volumeMatch) {
    return `${Number(volumeMatch[1])}ML`;
  }

  // Numeric waist (26..36) or EU footwear (38..45)
  const numericMatch = /^(?:W|WAIST|EU|GIAY)?(\d{2})$/.exec(compact);
  if (numericMatch) {
    const val = Number(numericMatch[1]);
    if (Number.isInteger(val) && val >= 20 && val <= 60) {
      return String(val);
    }
  }

  return compact;
}

export function isFreeSizeCode(raw: string | null | undefined): boolean {
  return normalizeSizeCode(raw) === FREESIZE_CODE;
}

type SizeOrderFamily =
  | 'ALPHA'
  | 'NUMERIC'
  | 'SHOE_EU'
  | 'SANDAL_DUAL'
  | 'VOLUME_ML'
  | 'COMBO'
  | 'FREESIZE'
  | 'OTHER';

function getCanonicalSizeOrder(code: string): {
  family: SizeOrderFamily;
  rank: number;
} {
  if (code === FREESIZE_CODE) {
    return { family: 'FREESIZE', rank: 9999 };
  }
  const alphaRank = ALPHA_RANK_MAP.get(code);
  if (alphaRank !== undefined) {
    return { family: 'ALPHA', rank: alphaRank };
  }
  if (code === '4XL') {
    return { family: 'ALPHA', rank: ALPHA_SIZE_LADDER.length };
  }
  const dualRank = DUAL_SANDAL_RANK_MAP.get(code);
  if (dualRank !== undefined) {
    return { family: 'SANDAL_DUAL', rank: dualRank };
  }
  if (EU_SHOE_SET.has(code)) {
    return { family: 'SHOE_EU', rank: Number(code) };
  }
  if (/^\d{2}$/.test(code)) {
    return { family: 'NUMERIC', rank: Number(code) };
  }
  if (/^\d{1,3}ML$/.test(code)) {
    return { family: 'VOLUME_ML', rank: parseInt(code, 10) };
  }
  if (COMBO_PACK_SET.has(code)) {
    return { family: 'COMBO', rank: Number(code.slice(-1)) };
  }
  return { family: 'OTHER', rank: Number.MAX_SAFE_INTEGER };
}

function isKnownStandardSize(code: string): boolean {
  return (
    ALPHA_RANK_MAP.has(code) ||
    NUMERIC_WAIST_SET.has(code) ||
    EU_SHOE_SET.has(code) ||
    DUAL_SANDAL_RANK_MAP.has(code) ||
    PERFUME_VOLUME_SET.has(code) ||
    COMBO_PACK_SET.has(code) ||
    code === '4XL'
  );
}

/**
 * Deduplicates and deterministically sorts a list of size strings according to
 * canonical Alpha (`XXS..3XL`) or Numeric (`26..34+`) progression while preserving
 * relative order for any custom/unknown labels.
 */
export function sortSizesByLadder(
  sizes: readonly string[],
  options: { excludeFreeSize?: boolean } = {},
): string[] {
  const seen = new Set<string>();
  const indexed: Array<{ code: string; originalIdx: number }> = [];

  sizes.forEach((raw, idx) => {
    const norm = normalizeSizeCode(raw);
    if (!norm) return;
    if (options.excludeFreeSize && norm === FREESIZE_CODE) return;
    if (seen.has(norm)) return;
    seen.add(norm);
    indexed.push({ code: norm, originalIdx: idx });
  });

  const familyWeight: Record<SizeOrderFamily, number> = {
    ALPHA: 0,
    NUMERIC: 1,
    SHOE_EU: 2,
    SANDAL_DUAL: 3,
    VOLUME_ML: 4,
    COMBO: 5,
    OTHER: 6,
    FREESIZE: 7,
  };

  indexed.sort((a, b) => {
    const oa = getCanonicalSizeOrder(a.code);
    const ob = getCanonicalSizeOrder(b.code);
    if (oa.family !== ob.family) {
      return familyWeight[oa.family] - familyWeight[ob.family];
    }
    if (oa.rank !== ob.rank) {
      return oa.rank - ob.rank;
    }
    return a.originalIdx - b.originalIdx;
  });

  return indexed.map((entry) => entry.code);
}

function defaultLadderForSize(normCode: string): string[] {
  if (ALPHA_RANK_MAP.has(normCode)) {
    return [...ALPHA_SIZE_LADDER];
  }
  if (normCode === '4XL') {
    return [...ALPHA_SIZE_LADDER, '4XL'];
  }
  if (NUMERIC_WAIST_SET.has(normCode)) {
    return [...NUMERIC_WAIST_SIZE_LADDER];
  }
  if (EU_SHOE_SET.has(normCode)) {
    return [...EU_SHOE_SIZE_LADDER];
  }
  if (DUAL_SANDAL_RANK_MAP.has(normCode)) {
    return [...DUAL_SANDAL_SIZE_LADDER];
  }
  if (PERFUME_VOLUME_SET.has(normCode)) {
    return [...PERFUME_VOLUME_LADDER];
  }
  if (COMBO_PACK_SET.has(normCode)) {
    return [...COMBO_PACK_LADDER];
  }
  return [];
}

function pickAlternativesInDirection(
  ladder: readonly string[],
  currentIdx: number,
  targetIdx: number,
  direction: SizeLadderDirection,
): string[] {
  const out: string[] = [];
  if (direction === 'LARGER') {
    for (let i = targetIdx + 1; i < ladder.length; i += 1) {
      if (i !== currentIdx) out.push(ladder[i]);
    }
    for (let i = targetIdx - 1; i > currentIdx; i -= 1) {
      out.push(ladder[i]);
    }
  } else if (direction === 'SMALLER') {
    for (let i = targetIdx - 1; i >= 0; i -= 1) {
      if (i !== currentIdx) out.push(ladder[i]);
    }
    for (let i = targetIdx + 1; i < currentIdx; i += 1) {
      out.push(ladder[i]);
    }
  } else {
    // EXACT: nearest adjacent sizes first (+1, -1, +2, -2, ...)
    for (let dist = 1; dist < ladder.length; dist += 1) {
      const up = targetIdx + dist;
      const down = targetIdx - dist;
      if (up < ladder.length && up !== currentIdx) out.push(ladder[up]);
      if (down >= 0 && down !== currentIdx) out.push(ladder[down]);
    }
  }
  return out;
}

/**
 * Pure deterministic Size Ladder Resolver.
 * Maps a customer's current garment size and fit direction (`LARGER` / `SMALLER` / `EXACT`)
 * or explicit target size onto the exact next size step, respecting product-specific
 * `availableSizes`, `FREESIZE` items, and min/max size boundaries.
 */
export function resolveSizeStep(input: ResolveSizeStepInput): ResolveSizeStepResult {
  const normCurrent = normalizeSizeCode(input.currentSize);
  const normExplicit = normalizeSizeCode(input.explicitTargetSize);
  const stepCount: 1 | 2 = input.stepCount === 2 ? 2 : 1;

  const rawAvailable = Array.isArray(input.availableSizes) ? input.availableSizes : [];
  const normalizedAvailableAll = sortSizesByLadder(rawAvailable, {
    excludeFreeSize: false,
  });
  const steppedAvailable = sortSizesByLadder(rawAvailable, {
    excludeFreeSize: true,
  });

  // 1. Handle FREESIZE items (current size is FREESIZE or product only comes in FREESIZE)
  if (
    normCurrent === FREESIZE_CODE ||
    (normalizedAvailableAll.length > 0 && steppedAvailable.length === 0)
  ) {
    return {
      status: 'FREESIZE_NO_STEPS',
      normalizedCurrentSize: normCurrent || FREESIZE_CODE,
      targetSize: null,
      isFreeSize: true,
      boundaryReached: null,
      stepDelta: 0,
      sortedLadder: [FREESIZE_CODE],
      alternativeCandidateSizes: [],
      explanationVi:
        'Sản phẩm này là thiết kế Freesize (một kích cỡ duy nhất), nên không có bậc size lớn hơn hoặc nhỏ hơn để đổi.',
    };
  }

  // 2. Build active working ladder
  const hasCustomProductSizes = steppedAvailable.length > 0;
  let workingLadder: string[];

  if (hasCustomProductSizes) {
    workingLadder = steppedAvailable;
  } else if (normCurrent && isKnownStandardSize(normCurrent)) {
    workingLadder = defaultLadderForSize(normCurrent);
  } else if (normExplicit && isKnownStandardSize(normExplicit)) {
    workingLadder = defaultLadderForSize(normExplicit);
  } else {
    return {
      status: 'UNRECOGNIZED_SIZE',
      normalizedCurrentSize: normCurrent || null,
      targetSize: null,
      isFreeSize: false,
      boundaryReached: null,
      stepDelta: 0,
      sortedLadder: [],
      alternativeCandidateSizes: [],
      explanationVi: normCurrent
        ? `Không nhận diện được mã kích cỡ "${normCurrent}" trong thang size tiêu chuẩn của TryVibe Fashion Store.`
        : 'Chưa xác định được kích cỡ hiện tại của sản phẩm để tính bậc size đổi.',
    };
  }

  // 3. Explicit target size takes precedence when specified
  if (normExplicit) {
    if (normExplicit === FREESIZE_CODE) {
      return {
        status: 'FREESIZE_NO_STEPS',
        normalizedCurrentSize: normCurrent || null,
        targetSize: null,
        isFreeSize: true,
        boundaryReached: null,
        stepDelta: 0,
        sortedLadder: workingLadder,
        alternativeCandidateSizes: [],
        explanationVi:
          'Kích cỡ đích Freesize là thiết kế một cỡ duy nhất, không áp dụng đổi bậc size.',
      };
    }

    const explicitIdx = workingLadder.indexOf(normExplicit);
    const currentIdx = normCurrent ? workingLadder.indexOf(normCurrent) : -1;

    if (explicitIdx !== -1) {
      const stepDelta = currentIdx !== -1 ? explicitIdx - currentIdx : 0;
      const effectiveDir: SizeLadderDirection =
        stepDelta > 0 ? 'LARGER' : stepDelta < 0 ? 'SMALLER' : 'EXACT';
      return {
        status: 'RESOLVED',
        normalizedCurrentSize: normCurrent || null,
        targetSize: normExplicit,
        isFreeSize: false,
        boundaryReached: null,
        stepDelta,
        sortedLadder: workingLadder,
        alternativeCandidateSizes: pickAlternativesInDirection(
          workingLadder,
          currentIdx,
          explicitIdx,
          effectiveDir,
        ),
        explanationVi: normCurrent
          ? `Đề xuất đổi trực tiếp từ Size ${normCurrent} sang Size ${normExplicit} theo yêu cầu của Quý khách.`
          : `Đã xác định kích cỡ mong muốn là Size ${normExplicit}.`,
      };
    }

    // Explicit size not in product's available ladder -> check if beyond min/max boundary
    if (hasCustomProductSizes && isKnownStandardSize(normExplicit)) {
      const expOrder = getCanonicalSizeOrder(normExplicit);
      const minOrder = getCanonicalSizeOrder(workingLadder[0]);
      const maxOrder = getCanonicalSizeOrder(workingLadder[workingLadder.length - 1]);

      if (expOrder.family === maxOrder.family && expOrder.rank > maxOrder.rank) {
        return {
          status: 'BOUNDARY_MAX_REACHED',
          normalizedCurrentSize: normCurrent || null,
          targetSize: null,
          isFreeSize: false,
          boundaryReached: 'MAX',
          stepDelta: 0,
          sortedLadder: workingLadder,
          alternativeCandidateSizes: [],
          explanationVi: `Mẫu sản phẩm này chỉ sản xuất tới cỡ lớn nhất là Size ${workingLadder[workingLadder.length - 1]}, chưa có Size ${normExplicit}.`,
        };
      }

      if (expOrder.family === minOrder.family && expOrder.rank < minOrder.rank) {
        return {
          status: 'BOUNDARY_MIN_REACHED',
          normalizedCurrentSize: normCurrent || null,
          targetSize: null,
          isFreeSize: false,
          boundaryReached: 'MIN',
          stepDelta: 0,
          sortedLadder: workingLadder,
          alternativeCandidateSizes: [],
          explanationVi: `Mẫu sản phẩm này chỉ sản xuất từ cỡ nhỏ nhất là Size ${workingLadder[0]}, chưa có Size ${normExplicit}.`,
        };
      }
    }

    return {
      status: 'UNRECOGNIZED_SIZE',
      normalizedCurrentSize: normCurrent || null,
      targetSize: null,
      isFreeSize: false,
      boundaryReached: null,
      stepDelta: 0,
      sortedLadder: workingLadder,
      alternativeCandidateSizes: [],
      explanationVi: `Kích cỡ "${normExplicit}" không nằm trong dải size hợp lệ của sản phẩm (${workingLadder.join(', ')}).`,
    };
  }

  // 4. Locate currentSize on workingLadder (or position relative to product's available ladder)
  if (!normCurrent) {
    return {
      status: 'UNRECOGNIZED_SIZE',
      normalizedCurrentSize: null,
      targetSize: null,
      isFreeSize: false,
      boundaryReached: null,
      stepDelta: 0,
      sortedLadder: workingLadder,
      alternativeCandidateSizes: [],
      explanationVi: 'Chưa xác định được kích cỡ hiện tại của sản phẩm.',
    };
  }

  const currentIdx = workingLadder.indexOf(normCurrent);

  // Handle case where currentSize is a valid standard size (e.g. from older lot) not present in current availableSizes
  if (currentIdx === -1) {
    if (hasCustomProductSizes && isKnownStandardSize(normCurrent)) {
      const curOrder = getCanonicalSizeOrder(normCurrent);
      const sameFamilySizes = workingLadder.filter(
        (code) => getCanonicalSizeOrder(code).family === curOrder.family,
      );
      if (sameFamilySizes.length > 0) {
        if (input.direction === 'LARGER') {
          const largerSizes = sameFamilySizes.filter(
            (code) => getCanonicalSizeOrder(code).rank > curOrder.rank,
          );
          if (largerSizes.length === 0) {
            return {
              status: 'BOUNDARY_MAX_REACHED',
              normalizedCurrentSize: normCurrent,
              targetSize: null,
              isFreeSize: false,
              boundaryReached: 'MAX',
              stepDelta: 0,
              sortedLadder: workingLadder,
              alternativeCandidateSizes: [],
              explanationVi: `Size ${normCurrent} đã ở mức lớn nhất so với dải size hiện có (${workingLadder.join(', ')}), không có cỡ lớn hơn.`,
            };
          }
          const pickedIdx = Math.min(stepCount - 1, largerSizes.length - 1);
          const target = largerSizes[pickedIdx];
          return {
            status: 'RESOLVED',
            normalizedCurrentSize: normCurrent,
            targetSize: target,
            isFreeSize: false,
            boundaryReached: null,
            stepDelta: pickedIdx + 1,
            sortedLadder: workingLadder,
            alternativeCandidateSizes: largerSizes.filter((s) => s !== target),
            explanationVi: `Đề xuất tăng từ Size ${normCurrent} lên Size ${target} trong dải size hiện có của sản phẩm.`,
          };
        }

        if (input.direction === 'SMALLER') {
          const smallerSizes = sameFamilySizes
            .filter((code) => getCanonicalSizeOrder(code).rank < curOrder.rank)
            .reverse();
          if (smallerSizes.length === 0) {
            return {
              status: 'BOUNDARY_MIN_REACHED',
              normalizedCurrentSize: normCurrent,
              targetSize: null,
              isFreeSize: false,
              boundaryReached: 'MIN',
              stepDelta: 0,
              sortedLadder: workingLadder,
              alternativeCandidateSizes: [],
              explanationVi: `Size ${normCurrent} đã ở mức nhỏ nhất so với dải size hiện có (${workingLadder.join(', ')}), không có cỡ nhỏ hơn.`,
            };
          }
          const pickedIdx = Math.min(stepCount - 1, smallerSizes.length - 1);
          const target = smallerSizes[pickedIdx];
          return {
            status: 'RESOLVED',
            normalizedCurrentSize: normCurrent,
            targetSize: target,
            isFreeSize: false,
            boundaryReached: null,
            stepDelta: -(pickedIdx + 1),
            sortedLadder: workingLadder,
            alternativeCandidateSizes: smallerSizes.filter((s) => s !== target),
            explanationVi: `Đề xuất giảm từ Size ${normCurrent} xuống Size ${target} trong dải size hiện có của sản phẩm.`,
          };
        }
      }
    }

    return {
      status: 'UNRECOGNIZED_SIZE',
      normalizedCurrentSize: normCurrent,
      targetSize: null,
      isFreeSize: false,
      boundaryReached: null,
      stepDelta: 0,
      sortedLadder: workingLadder,
      alternativeCandidateSizes: [],
      explanationVi: `Không nhận diện được mã size "${normCurrent}" trong bảng kích cỡ của sản phẩm.`,
    };
  }

  // 5. Compute step based on direction
  if (input.direction === 'EXACT') {
    return {
      status: 'RESOLVED',
      normalizedCurrentSize: normCurrent,
      targetSize: normCurrent,
      isFreeSize: false,
      boundaryReached: null,
      stepDelta: 0,
      sortedLadder: workingLadder,
      alternativeCandidateSizes: pickAlternativesInDirection(
        workingLadder,
        currentIdx,
        currentIdx,
        'EXACT',
      ),
      explanationVi: `Giữ nguyên kích cỡ tham chiếu Size ${normCurrent}.`,
    };
  }

  if (input.direction === 'LARGER') {
    if (currentIdx >= workingLadder.length - 1) {
      return {
        status: 'BOUNDARY_MAX_REACHED',
        normalizedCurrentSize: normCurrent,
        targetSize: null,
        isFreeSize: false,
        boundaryReached: 'MAX',
        stepDelta: 0,
        sortedLadder: workingLadder,
        alternativeCandidateSizes: [],
        explanationVi: `Size ${normCurrent} đã là kích cỡ lớn nhất trong dải size của mẫu này (${workingLadder.join(' → ')}), nên không còn bậc size lớn hơn.`,
      };
    }

    const clampedTargetIdx = Math.min(workingLadder.length - 1, currentIdx + stepCount);
    const targetSize = workingLadder[clampedTargetIdx];
    const actualDelta = clampedTargetIdx - currentIdx;
    const clampedNote =
      actualDelta < stepCount
        ? ` (Size ${targetSize} là cỡ lớn nhất của mẫu này)`
        : '';

    return {
      status: 'RESOLVED',
      normalizedCurrentSize: normCurrent,
      targetSize,
      isFreeSize: false,
      boundaryReached: null,
      stepDelta: actualDelta,
      sortedLadder: workingLadder,
      alternativeCandidateSizes: pickAlternativesInDirection(
        workingLadder,
        currentIdx,
        clampedTargetIdx,
        'LARGER',
      ),
      explanationVi: `Tăng ${actualDelta} bậc từ Size ${normCurrent} lên Size ${targetSize}${clampedNote}.`,
    };
  }

  // direction === 'SMALLER'
  if (currentIdx <= 0) {
    return {
      status: 'BOUNDARY_MIN_REACHED',
      normalizedCurrentSize: normCurrent,
      targetSize: null,
      isFreeSize: false,
      boundaryReached: 'MIN',
      stepDelta: 0,
      sortedLadder: workingLadder,
      alternativeCandidateSizes: [],
      explanationVi: `Size ${normCurrent} đã là kích cỡ nhỏ nhất trong dải size của mẫu này (${workingLadder.join(' → ')}), nên không còn bậc size nhỏ hơn.`,
    };
  }

  const clampedTargetIdx = Math.max(0, currentIdx - stepCount);
  const targetSize = workingLadder[clampedTargetIdx];
  const actualDelta = clampedTargetIdx - currentIdx;
  const clampedNote =
    Math.abs(actualDelta) < stepCount
      ? ` (Size ${targetSize} là cỡ nhỏ nhất của mẫu này)`
      : '';

  return {
    status: 'RESOLVED',
    normalizedCurrentSize: normCurrent,
    targetSize,
    isFreeSize: false,
    boundaryReached: null,
    stepDelta: actualDelta,
    sortedLadder: workingLadder,
    alternativeCandidateSizes: pickAlternativesInDirection(
      workingLadder,
      currentIdx,
      clampedTargetIdx,
      'SMALLER',
    ),
    explanationVi: `Giảm ${Math.abs(actualDelta)} bậc từ Size ${normCurrent} xuống Size ${targetSize}${clampedNote}.`,
  };
}

function extractRowsFromSizeChart(sizeChart: SizeChartInput): SizeChartRowLike[] {
  if (!sizeChart) {
    return [];
  }
  if (Array.isArray(sizeChart)) {
    return [...sizeChart];
  }
  if ('rows' in sizeChart && Array.isArray(sizeChart.rows)) {
    return [...sizeChart.rows];
  }
  return [];
}

function isPositiveFinite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function scoreRangeFit(
  value: number,
  minVal: number | null | undefined,
  maxVal: number | null | undefined,
  scale: number,
  tightMultiplier: number,
): number | null {
  const hasMin = isPositiveFinite(minVal);
  const hasMax = isPositiveFinite(maxVal);
  if (!hasMin && !hasMax) return null;

  if (hasMin && hasMax) {
    const low = Math.min(minVal, maxVal);
    const high = Math.max(minVal, maxVal);
    const mid = (low + high) / 2;
    if (value >= low && value <= high) {
      return (Math.abs(value - mid) / Math.max(scale, high - low)) * 0.35;
    }
    if (value > high) {
      return 1 + ((value - high) / scale) * tightMultiplier;
    }
    return 1 + ((low - value) / scale);
  }

  const target = hasMin ? minVal : maxVal!;
  if (value > target) {
    return ((value - target) / scale) * tightMultiplier;
  }
  return (target - value) / scale;
}

function scoreSingleOrRangeMetric(
  value: number | null | undefined,
  singleTarget: number | null | undefined,
  minVal: number | null | undefined,
  maxVal: number | null | undefined,
  scale: number,
  weight: number,
): number | null {
  if (!isPositiveFinite(value)) return null;

  if (isPositiveFinite(minVal) || isPositiveFinite(maxVal)) {
    const rangePenalty = scoreRangeFit(value, minVal, maxVal, scale, 1.45);
    return rangePenalty !== null ? rangePenalty * weight : null;
  }

  if (isPositiveFinite(singleTarget)) {
    const diff = value - singleTarget;
    const raw =
      diff > 0 ? (diff / scale) * 1.35 : (Math.abs(diff) / scale) * 0.95;
    return raw * weight;
  }

  return null;
}

/**
 * Pure deterministic size recommender matching real `SizeChart` rows against body measurements
 * (`heightCm`, `weightKg`, `bustCm`, `waistCm`, `hipCm`) while strictly respecting an explicit
 * customer `fitComplaint` (`LARGER` = currently too tight, `SMALLER` = currently too loose).
 */
export function recommendSizeByMeasurements(
  sizeChart: SizeChartInput,
  measurements: SizeMeasurementProfile | null | undefined,
  currentSize?: string | null,
  fitComplaint?: 'LARGER' | 'SMALLER' | null,
): RecommendSizeByMeasurementsResult {
  const normCurrent = normalizeSizeCode(currentSize);
  const rawRows = extractRowsFromSizeChart(sizeChart);

  const hasAnyMeasurement = Boolean(
    measurements &&
      (isPositiveFinite(measurements.heightCm) ||
        isPositiveFinite(measurements.weightKg) ||
        isPositiveFinite(measurements.chestCm) ||
        isPositiveFinite(measurements.bustCm) ||
        isPositiveFinite(measurements.waistCm) ||
        isPositiveFinite(measurements.hipCm) ||
        isPositiveFinite(measurements.footLengthCm)),
  );

  // Deduplicate and order chart rows by canonical ladder order
  const rowByCode = new Map<string, SizeChartRowLike>();
  for (const row of rawRows) {
    const code = normalizeSizeCode(row.sizeCode);
    if (code && !rowByCode.has(code)) {
      rowByCode.set(code, { ...row, sizeCode: code });
    }
  }

  const allCodes = sortSizesByLadder(Array.from(rowByCode.keys()), {
    excludeFreeSize: false,
  });
  const steppedCodes = sortSizesByLadder(Array.from(rowByCode.keys()), {
    excludeFreeSize: true,
  });

  if (
    normCurrent === FREESIZE_CODE ||
    (allCodes.length > 0 && steppedCodes.length === 0)
  ) {
    return {
      status: 'FREESIZE_NO_STEPS',
      matched: false,
      matchedByChart: false,
      recommendedSize: null,
      targetSize: null,
      normalizedCurrentSize: normCurrent || FREESIZE_CODE,
      isFreeSize: true,
      boundaryReached: null,
      fitComplaintApplied: false,
      confidence: 1,
      sortedLadder: [FREESIZE_CODE],
      alternativeSizes: [],
      explanationVi:
        'Sản phẩm là thiết kế Freesize (một kích cỡ duy nhất), không có bậc size khác để đổi theo số đo.',
    };
  }

  // Fallback when sizeChart has no stepped rows or no measurements were provided
  if (steppedCodes.length === 0 || !hasAnyMeasurement || !measurements) {
    if (normCurrent && fitComplaint) {
      const stepped = resolveSizeStep({
        currentSize: normCurrent,
        direction: fitComplaint,
        stepCount: 1,
        availableSizes: steppedCodes.length > 0 ? steppedCodes : undefined,
      });
      return {
        status: stepped.status,
        matched: stepped.status === 'RESOLVED',
        matchedByChart: false,
        recommendedSize: stepped.targetSize,
        targetSize: stepped.targetSize,
        normalizedCurrentSize: stepped.normalizedCurrentSize,
        isFreeSize: stepped.isFreeSize,
        boundaryReached: stepped.boundaryReached,
        fitComplaintApplied: stepped.status === 'RESOLVED',
        confidence: stepped.status === 'RESOLVED' ? 0.72 : 0,
        sortedLadder: stepped.sortedLadder,
        alternativeSizes: stepped.alternativeCandidateSizes,
        explanationVi: stepped.explanationVi,
      };
    }

    return {
      status: 'UNRECOGNIZED_SIZE',
      matched: false,
      matchedByChart: false,
      recommendedSize: null,
      targetSize: null,
      normalizedCurrentSize: normCurrent || null,
      isFreeSize: false,
      boundaryReached: null,
      fitComplaintApplied: false,
      confidence: 0,
      sortedLadder: steppedCodes,
      alternativeSizes: [],
      explanationVi:
        steppedCodes.length === 0
          ? 'Chưa có bảng thông số size chi tiết cho sản phẩm này.'
          : 'Chưa có số đo cơ thể (chiều cao, cân nặng hoặc vòng ngực/eo/hông) để đối chiếu bảng size.',
    };
  }

  // Score every stepped row in the real SizeChart
  let bestIdx = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let matchedMetricCount = 0;

  steppedCodes.forEach((code, idx) => {
    const row = rowByCode.get(code)!;
    let penaltySum = 0;
    let weightCount = 0;

    const heightPenalty = isPositiveFinite(measurements.heightCm)
      ? scoreRangeFit(measurements.heightCm, row.heightMinCm, row.heightMaxCm, 4.5, 1.15)
      : null;
    if (heightPenalty !== null) {
      penaltySum += heightPenalty * 0.9;
      weightCount += 1;
    }

    const weightPenalty = isPositiveFinite(measurements.weightKg)
      ? scoreRangeFit(measurements.weightKg, row.weightMinKg, row.weightMaxKg, 3.5, 1.5)
      : null;
    if (weightPenalty !== null) {
      penaltySum += weightPenalty * 1.4;
      weightCount += 1;
    }

    const bustPenalty = scoreSingleOrRangeMetric(
      measurements.chestCm ?? measurements.bustCm,
      row.chestCm ?? row.bustCm,
      row.chestMinCm,
      row.chestMaxCm,
      3.5,
      1.3,
    );
    if (bustPenalty !== null) {
      penaltySum += bustPenalty;
      weightCount += 1;
    }

    const footPenalty = scoreSingleOrRangeMetric(
      measurements.footLengthCm,
      row.footLengthCm,
      row.footLengthMinCm,
      row.footLengthMaxCm,
      0.7,
      1.8,
    );
    if (footPenalty !== null) {
      penaltySum += footPenalty;
      weightCount += 1;
    }

    const waistPenalty = scoreSingleOrRangeMetric(
      measurements.waistCm,
      row.waistCm,
      row.waistMinCm,
      row.waistMaxCm,
      3.0,
      1.4,
    );
    if (waistPenalty !== null) {
      penaltySum += waistPenalty;
      weightCount += 1;
    }

    const hipPenalty = scoreSingleOrRangeMetric(
      measurements.hipCm,
      row.hipCm,
      row.hipMinCm,
      row.hipMaxCm,
      3.5,
      1.25,
    );
    if (hipPenalty !== null) {
      penaltySum += hipPenalty;
      weightCount += 1;
    }

    const avgPenalty = weightCount > 0 ? penaltySum / weightCount : Number.POSITIVE_INFINITY;
    if (avgPenalty < bestPenalty) {
      bestPenalty = avgPenalty;
      bestIdx = idx;
      matchedMetricCount = weightCount;
    }
  });

  if (matchedMetricCount === 0) {
    if (normCurrent && fitComplaint) {
      const stepped = resolveSizeStep({
        currentSize: normCurrent,
        direction: fitComplaint,
        stepCount: 1,
        availableSizes: steppedCodes,
      });
      return {
        status: stepped.status,
        matched: stepped.status === 'RESOLVED',
        matchedByChart: false,
        recommendedSize: stepped.targetSize,
        targetSize: stepped.targetSize,
        normalizedCurrentSize: stepped.normalizedCurrentSize,
        isFreeSize: stepped.isFreeSize,
        boundaryReached: stepped.boundaryReached,
        fitComplaintApplied: stepped.status === 'RESOLVED',
        confidence: stepped.status === 'RESOLVED' ? 0.72 : 0,
        sortedLadder: stepped.sortedLadder,
        alternativeSizes: stepped.alternativeCandidateSizes,
        explanationVi: stepped.explanationVi,
      };
    }

    return {
      status: 'UNRECOGNIZED_SIZE',
      matched: false,
      matchedByChart: false,
      recommendedSize: null,
      targetSize: null,
      normalizedCurrentSize: normCurrent || null,
      isFreeSize: false,
      boundaryReached: null,
      fitComplaintApplied: false,
      confidence: 0,
      sortedLadder: steppedCodes,
      alternativeSizes: [],
      explanationVi:
        'Bảng thông số sản phẩm chưa có chỉ số tương ứng với số đo Quý khách cung cấp.',
    };
  }

  let chosenIdx = bestIdx;
  let fitComplaintApplied = false;
  const currentIdx = normCurrent ? steppedCodes.indexOf(normCurrent) : -1;

  // Strictly respect fit complaint direction relative to currentSize
  if (fitComplaint === 'LARGER' && currentIdx !== -1) {
    if (chosenIdx <= currentIdx) {
      if (currentIdx + 1 >= steppedCodes.length) {
        return {
          status: 'BOUNDARY_MAX_REACHED',
          matched: false,
          matchedByChart: true,
          recommendedSize: null,
          targetSize: null,
          normalizedCurrentSize: normCurrent,
          isFreeSize: false,
          boundaryReached: 'MAX',
          fitComplaintApplied: true,
          confidence: 0.9,
          sortedLadder: steppedCodes,
          alternativeSizes: [],
          explanationVi: `Size ${normCurrent} đã là kích cỡ lớn nhất trong bảng thông số sản phẩm (${steppedCodes.join(' → ')}), không còn cỡ lớn hơn để đổi.`,
        };
      }
      chosenIdx = currentIdx + 1;
      fitComplaintApplied = true;
    } else {
      fitComplaintApplied = true;
    }
  } else if (fitComplaint === 'SMALLER' && currentIdx !== -1) {
    if (chosenIdx >= currentIdx) {
      if (currentIdx - 1 < 0) {
        return {
          status: 'BOUNDARY_MIN_REACHED',
          matched: false,
          matchedByChart: true,
          recommendedSize: null,
          targetSize: null,
          normalizedCurrentSize: normCurrent,
          isFreeSize: false,
          boundaryReached: 'MIN',
          fitComplaintApplied: true,
          confidence: 0.9,
          sortedLadder: steppedCodes,
          alternativeSizes: [],
          explanationVi: `Size ${normCurrent} đã là kích cỡ nhỏ nhất trong bảng thông số sản phẩm (${steppedCodes.join(' → ')}), không còn cỡ nhỏ hơn để đổi.`,
        };
      }
      chosenIdx = currentIdx - 1;
      fitComplaintApplied = true;
    } else {
      fitComplaintApplied = true;
    }
  }

  const recommendedSize = steppedCodes[chosenIdx];
  const confidence = Number(
    Math.max(0.58, Math.min(0.96, 0.92 - Math.min(0.3, bestPenalty * 0.14))).toFixed(2),
  );

  const effectiveDirection: SizeLadderDirection =
    fitComplaint ?? (currentIdx !== -1 && chosenIdx > currentIdx
      ? 'LARGER'
      : currentIdx !== -1 && chosenIdx < currentIdx
        ? 'SMALLER'
        : 'EXACT');

  const alternativeSizes = pickAlternativesInDirection(
    steppedCodes,
    currentIdx,
    chosenIdx,
    effectiveDirection,
  );

  const metricSummaryParts: string[] = [];
  if (isPositiveFinite(measurements.heightCm)) {
    metricSummaryParts.push(`${Math.round(measurements.heightCm)}cm`);
  }
  if (isPositiveFinite(measurements.weightKg)) {
    metricSummaryParts.push(`${Math.round(measurements.weightKg)}kg`);
  }
  if (isPositiveFinite(measurements.bustCm)) {
    metricSummaryParts.push(`ngực ${Math.round(measurements.bustCm)}cm`);
  }
  if (isPositiveFinite(measurements.waistCm)) {
    metricSummaryParts.push(`eo ${Math.round(measurements.waistCm)}cm`);
  }
  if (isPositiveFinite(measurements.hipCm)) {
    metricSummaryParts.push(`hông ${Math.round(measurements.hipCm)}cm`);
  }
  const metricText = metricSummaryParts.join(' · ');

  const complaintClause =
    fitComplaint === 'LARGER' && normCurrent
      ? ` kết hợp phản hồi mặc Size ${normCurrent} hơi chật`
      : fitComplaint === 'SMALLER' && normCurrent
        ? ` kết hợp phản hồi mặc Size ${normCurrent} hơi rộng`
        : '';

  return {
    status: 'RESOLVED',
    matched: true,
    matchedByChart: true,
    recommendedSize,
    targetSize: recommendedSize,
    normalizedCurrentSize: normCurrent || null,
    isFreeSize: false,
    boundaryReached: null,
    fitComplaintApplied,
    confidence,
    sortedLadder: steppedCodes,
    alternativeSizes,
    explanationVi: `Đối chiếu bảng thông số sản phẩm với số đo ${metricText}${complaintClause}, TryVibe đề xuất chọn Size ${recommendedSize}.`,
  };
}

export const SizeLadderResolver = {
  ALPHA_SIZE_LADDER,
  MENS_ALPHA_SIZE_LADDER,
  NUMERIC_WAIST_SIZE_LADDER,
  MENS_WAIST_SIZE_LADDER,
  EU_SHOE_SIZE_LADDER,
  DUAL_SANDAL_SIZE_LADDER,
  PERFUME_VOLUME_LADDER,
  COMBO_PACK_LADDER,
  FREESIZE_CODE,
  normalizeSizeCode,
  isFreeSizeCode,
  sortSizesByLadder,
  resolveSizeStep,
  recommendSizeByMeasurements,
} as const;
