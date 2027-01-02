import { z } from 'zod';

export type HeaderBag = Record<string, string | string[] | undefined>;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VND_FORMATTER = new Intl.NumberFormat('vi-VN');
const DATETIME_VI_FORMATTER = new Intl.DateTimeFormat('vi-VN', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const TRUE_QUERY_LITERALS = new Set(['true', '1', 'yes', 'on']);
const FALSE_QUERY_LITERALS = new Set(['false', '0', 'no', 'off']);

export const OptionalQueryBooleanSchema = z
  .union([z.boolean(), z.number(), z.string()])
  .optional()
  .transform((val, ctx): boolean | undefined => {
    if (val === undefined || val === '') return undefined;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') {
      if (val === 1) return true;
      if (val === 0) return false;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Expected boolean query value (true/false/1/0).',
      });
      return z.NEVER;
    }
    const normalized = val.trim().toLowerCase();
    if (!normalized) return undefined;
    if (TRUE_QUERY_LITERALS.has(normalized)) return true;
    if (FALSE_QUERY_LITERALS.has(normalized)) return false;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Expected boolean query value (true/false/1/0).',
    });
    return z.NEVER;
  });

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : fallback;
}

export function asNullableStr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function toIso(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? new Date().toISOString()
      : value.toISOString();
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = new Date(value.trim());
    return Number.isNaN(parsed.getTime())
      ? new Date().toISOString()
      : parsed.toISOString();
  }
  return new Date().toISOString();
}

export function toIsoNullable(
  value: Date | string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim().length === 0) return null;
  const parsed = value instanceof Date ? value : new Date(value.trim());
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function parseOptionalBoolean(value: unknown, fallback: boolean): boolean;
export function parseOptionalBoolean(value: unknown): boolean | undefined;
export function parseOptionalBoolean(
  value: unknown,
  fallback?: boolean,
): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (
    normalized === 'true' ||
    normalized === '1' ||
    normalized === 'yes' ||
    normalized === 'on'
  ) {
    return true;
  }
  if (
    normalized === 'false' ||
    normalized === '0' ||
    normalized === 'no' ||
    normalized === 'off'
  ) {
    return false;
  }
  return fallback;
}

export function parseOptionalInt(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : undefined;
  }
  const trimmed = String(value).trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function slugifyVi(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function formatVnd(
  amount: number | null | undefined,
  fallback = '0₫',
): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return fallback;
  const rounded = Math.round(amount);
  return `${VND_FORMATTER.format(Object.is(rounded, -0) ? 0 : rounded)}₫`;
}

export function formatDateTimeVi(
  iso: string | Date | null | undefined,
  emptyFallback = '—',
): string {
  if (!iso) return emptyFallback;
  const dt = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return typeof iso === 'string' ? iso.slice(0, 16) : emptyFallback;
  }
  return DATETIME_VI_FORMATTER.format(dt);
}

export function escapeXml(raw: string | number | null | undefined): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return value < min ? min : value > max ? max : value;
}

export function lerp(start: number, end: number, t: number): number {
  return start + (end - start) * t;
}

export function readSingleHeader(
  headers: HeaderBag | Headers | null | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    const val = headers.get(name)?.trim();
    return val && val.length > 0 ? val : null;
  }
  const bag = headers as HeaderBag;
  const lower = name.toLowerCase();
  let raw = bag[name] ?? bag[lower];
  if (raw === undefined) {
    for (const key of Object.keys(bag)) {
      if (key.toLowerCase() === lower) {
        raw = bag[key];
        break;
      }
    }
  }
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Strips Vietnamese diacritics (NFD `[\u0300-\u036f]` + `đ/Đ -> d`), lowercases,
 * and collapses consecutive whitespace. Safe on null/undefined/non-string values.
 */
export function foldVietnamese(input: string | null | undefined): string {
  if (typeof input !== 'string' || !input) return '';
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Folds Vietnamese diacritics and strips punctuation/non-alphanumeric characters
 * into space-separated lowercase ASCII tokens (matching showroom/RAG matching).
 */
export function foldVietnameseAscii(input: string | null | undefined): string {
  const folded = foldVietnamese(input);
  return folded ? folded.replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
}

/**
 * Bounded insertion helper for runtime in-memory fallback Maps.
 * Evicts expired entries first (when predicate provided), then oldest entries
 * by JS Map insertion order so `map.size` never exceeds `maxEntries`.
 */
export function boundedMapSet<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
  isExpired?: (value: V) => boolean,
): void {
  const cap = Math.max(1, Math.floor(maxEntries));
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= cap) {
    if (isExpired) {
      for (const [k, v] of map.entries()) {
        if (isExpired(v)) {
          map.delete(k);
        }
      }
    }
    while (map.size >= cap) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

interface MinimalClipboardElement {
  value: string;
  setAttribute(name: string, value: string): void;
  style: Record<string, string>;
  select(): void;
}

interface MinimalClipboardDocument {
  createElement(tag: string): MinimalClipboardElement;
  body?: {
    appendChild(el: MinimalClipboardElement): void;
    removeChild(el: MinimalClipboardElement): void;
  } | null;
  execCommand?(command: string): boolean;
}

/**
 * SSR-safe clipboard write helper using `navigator.clipboard.writeText`
 * with an invisible readonly `<textarea>` + `document.execCommand('copy')` fallback.
 */
export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof text !== 'string' || !text) return false;
  const g = globalThis as {
    navigator?: { clipboard?: { writeText?: (val: string) => Promise<void> } };
    document?: MinimalClipboardDocument;
  };
  try {
    if (g.navigator?.clipboard && typeof g.navigator.clipboard.writeText === 'function') {
      await g.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand('copy') fallback
  }
  const doc = g.document;
  if (!doc?.body || typeof doc.createElement !== 'function') return false;
  try {
    const ta = doc.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    doc.body.appendChild(ta);
    ta.select();
    const ok = typeof doc.execCommand === 'function' ? doc.execCommand('copy') : false;
    doc.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

const HTTP_URL_REFINEMENT_MESSAGE_VI =
  'URL chỉ được phép dùng giao thức https:// hoặc http:// và không chứa thông tin đăng nhập.';

/**
 * Contract-level URL guard: accepts only valid `http://` or `https://` URLs
 * with a non-empty hostname, no control characters, and no embedded `username`/`password`.
 */
export function isAllowedHttpUrl(value: string): boolean {
  if (!value || hasControlChars(value)) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function isAllowedHttpOrEmptyUrl(value: string): boolean {
  return value === '' || isAllowedHttpUrl(value);
}

export const optionalHttpUrlSchema = (maxLength: number) =>
  z
    .string()
    .trim()
    .max(maxLength)
    .refine(isAllowedHttpOrEmptyUrl, {
      message: HTTP_URL_REFINEMENT_MESSAGE_VI,
    });

export const requiredHttpUrlSchema = (maxLength: number) =>
  z
    .string()
    .trim()
    .max(maxLength)
    .refine(isAllowedHttpUrl, {
      message: HTTP_URL_REFINEMENT_MESSAGE_VI,
    });
