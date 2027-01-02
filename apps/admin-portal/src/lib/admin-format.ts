import {
  asFiniteNumber,
  asNullableStr,
  asRecord,
  copyTextWithFallback,
  foldVietnamese,
  foldVietnameseAscii,
  formatDateTimeVi as formatDateTimeViContract,
  formatVnd as formatVndContract,
  hasControlChars,
  slugifyVi,
  toIsoNullable,
} from '@atelier/contracts';

export {
  asFiniteNumber,
  asNullableStr,
  asRecord,
  copyTextWithFallback,
  foldVietnamese,
  foldVietnameseAscii,
  hasControlChars,
  slugifyVi,
  toIsoNullable as toIsoOrNull,
};

const VI_INTEGER_FORMATTER = new Intl.NumberFormat('vi-VN');

export function formatIntegerVi(value: number | null | undefined): string {
  const safe = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0;
  return VI_INTEGER_FORMATTER.format(safe);
}

export function maskOrderStaffPhoneMiddle(
  rawPhone: string | null | undefined,
): string | null {
  if (typeof rawPhone !== 'string') return null;
  const trimmed = rawPhone.trim();
  if (!trimmed || trimmed === '—') return null;
  if (trimmed.includes('*')) return trimmed;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
}

export function maskOrderStaffStreetAddress(
  rawAddress: string | null | undefined,
  options?: { preserveDistrictOnTwoPart?: boolean },
): string | null {
  if (typeof rawAddress !== 'string') return null;
  const trimmed = rawAddress.trim();
  if (!trimmed || trimmed === '—') return null;
  if (trimmed.startsWith('***')) return trimmed;
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= 1) {
    return '*** (Đã ẩn số nhà — Chế độ CSKH)';
  }
  if (options?.preserveDistrictOnTwoPart && parts.length === 2) {
    return `***, ${parts[1]}`;
  }
  return parts.slice(1).join(', ');
}

export function maskPhoneForOrderStaff(raw: string | null | undefined): string {
  return maskOrderStaffPhoneMiddle(raw) ?? '—';
}

export function maskStreetAddressForOrderStaff(raw: string | null | undefined): string {
  return (
    maskOrderStaffStreetAddress(raw, { preserveDistrictOnTwoPart: true }) ?? '—'
  );
}

export type AdminDateTimeVariant =
  | 'full'
  | 'fullVn'
  | 'shortYear'
  | 'withSeconds'
  | 'noYear'
  | 'noYearSeconds'
  | 'dateOnly'
  | 'dateOnlyVn'
  | 'timeOnly';

const EXTRA_DATE_TIME_FORMATTERS: Record<
  Exclude<AdminDateTimeVariant, 'full'>,
  Intl.DateTimeFormat
> = {
  fullVn: new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }),
  shortYear: new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }),
  withSeconds: new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }),
  noYear: new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }),
  noYearSeconds: new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }),
  dateOnly: new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }),
  dateOnlyVn: new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }),
  timeOnly: new Intl.DateTimeFormat('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
  }),
};

export interface FormatDateTimeOptions {
  variant?: AdminDateTimeVariant;
  emptyFallback?: string;
}

export function formatDateTimeVi(
  iso: string | null | undefined,
  options?: FormatDateTimeOptions,
): string {
  const emptyFallback = options?.emptyFallback ?? '—';
  const variant = options?.variant ?? 'full';
  if (variant === 'full') {
    return formatDateTimeViContract(iso, emptyFallback);
  }
  if (!iso) return emptyFallback;
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    const sliceLen =
      variant === 'dateOnly' || variant === 'dateOnlyVn'
        ? 10
        : variant === 'withSeconds' || variant === 'noYearSeconds'
          ? 19
          : 16;
    return iso.slice(0, sliceLen);
  }
  return EXTRA_DATE_TIME_FORMATTERS[variant].format(dt);
}

export function formatVnd(
  amount: number | null | undefined,
  fallback = '—',
): string {
  return formatVndContract(amount, fallback);
}

export function asStr(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0);
}

export function toLocalDtInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}
