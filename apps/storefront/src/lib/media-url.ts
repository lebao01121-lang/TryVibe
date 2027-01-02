import { hasControlChars } from '@atelier/contracts';

const LOCAL_MINIO_ORIGIN_RE =
  /^https?:\/\/(?:(?:127\.0\.0\.1|localhost):9000|(?:atelier-minio|atelier_minio|tryvibe-minio|minio)(?::\d+)?)(\/.*)?$/i;

const LOCAL_MEDIA_SERVICE_PUBLIC_RE =
  /^https?:\/\/(?:(?:127\.0\.0\.1|localhost)(?::4003)?|(?:media-service|atelier-media)(?::\d+)?)\/v1\/media\/public\/((?:atelier-public|atelier-garments|atelier-assets|atelier-private-tryon)(?:\/.*)?)$/i;

const BARE_STORAGE_BUCKET_PATH_RE =
  /^\/((?:atelier-public|atelier-garments|atelier-assets|atelier-private-tryon)\/.+)$/i;

const TRAVERSAL_SEGMENT_RE = /(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i;

function isRewritableLocalStorageUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    LOCAL_MINIO_ORIGIN_RE.test(trimmed) ||
    LOCAL_MEDIA_SERVICE_PUBLIC_RE.test(trimmed) ||
    BARE_STORAGE_BUCKET_PATH_RE.test(trimmed)
  );
}

/**
 * Rewrites local/Docker MinIO origins (`http://127.0.0.1:9000/...`,
 * `http://localhost:9000/...`, `http://atelier-minio:9000/...`), local
 * Media-Service public asset URLs (`http://127.0.0.1:4003/v1/media/public/<bucket>/<key>`),
 * and bare bucket paths (`/atelier-public/...`) to the same-origin `/storage/...`
 * Next.js proxy path so media loads cleanly across HTTPS Dev Tunnels / remote browsers
 * without forwarding port 9000 or causing Mixed-Content / hydration mismatches.
 */
export function rewriteLocalMinioUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';

  const minioMatch = LOCAL_MINIO_ORIGIN_RE.exec(trimmed);
  if (minioMatch) {
    const suffix = minioMatch[1] ?? '';
    if (!suffix || suffix === '/') {
      return '/storage';
    }
    return `/storage${suffix}`;
  }

  const mediaSvcMatch = LOCAL_MEDIA_SERVICE_PUBLIC_RE.exec(trimmed);
  if (mediaSvcMatch?.[1]) {
    return `/storage/${mediaSvcMatch[1]}`;
  }

  const bareBucketMatch = BARE_STORAGE_BUCKET_PATH_RE.exec(trimmed);
  if (bareBucketMatch?.[1]) {
    return `/storage/${bareBucketMatch[1]}`;
  }

  return trimmed;
}

const SAFE_MEDIA_BASE_ORIGIN = 'https://tryvibe.local';

export const CANONICAL_MALE_AVATAR_GLB_URL =
  '/storage/atelier-public/models3d/avatar/atelier-male-avatar.glb';

/**
 * Accessories with their own photo-based model in `public/models/products`, for the product page
 * viewer only: the avatar studio needs the baked file, which is fitted to the avatar's body.
 * `/models/*` is cached for a year, so a changed file needs a new name.
 */
export const PHOTO_MODEL_SLUGS: ReadonlySet<string> = new Set([
  'balo-campus-da-nang-chong-tham-seventy-seven',
  'balo-essential-truot-nuoc-y2010',
  'balo-laptop-nam-chong-tham-156',
  'dep-nam-eva-nguyen-khoi-sieu-nhe',
  'giay-loafer-nam-da-bo-penny',
  'giay-sneaker-nam-da-minimal',
  'giay-tay-oxford-derby-da-bo-the-ceo',
  'non-bucket-outdoor-chong-nang-y2010',
  'non-dad-hat-theu-minimal-the-beginner',
  'non-luoi-trai-nam-cotton-twill',
  'tui-deo-cheo-nam-crossbody-cordura',
  'tui-messenger-laptop-14-y2010',
  'tui-tote-canvas-minimal-no-style',
]);

/** Swaps only the baked default, so a model uploaded or removed by an admin still wins. */
export function resolveProductViewerModelUrl(model3dUrl: string | null): string | null {
  const slug = /\/models3d\/products\/([^/]+)\.glb(?:[?#]|$)/.exec(model3dUrl ?? '')?.[1];
  return slug && PHOTO_MODEL_SLUGS.has(slug) ? `/models/products/${slug}.glb` : model3dUrl;
}

/**
 * Strict allowlist for user-supplied/API media URLs (e.g. RMA evidence photos):
 * permits only `/storage/...`, `/media/...` (including local MinIO/:4003 URLs
 * rewritten to `/storage/...`), or credential-free `https://` URLs
 * with zero ASCII control chars, backslashes, or traversal segments.
 */
export function sanitizeSafeMediaUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /%5c/i.test(trimmed)
  ) {
    return null;
  }
  const candidate = rewriteLocalMinioUrl(trimmed);
  if (candidate.startsWith('/storage/') || candidate.startsWith('/media/')) {
    try {
      const parsed = new URL(candidate, SAFE_MEDIA_BASE_ORIGIN);
      if (
        parsed.origin !== SAFE_MEDIA_BASE_ORIGIN ||
        parsed.pathname.startsWith('//') ||
        !(
          parsed.pathname.startsWith('/storage/') ||
          parsed.pathname.startsWith('/media/')
        ) ||
        TRAVERSAL_SEGMENT_RE.test(candidate)
      ) {
        return null;
      }
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }
  if (candidate.toLowerCase().startsWith('https://')) {
    try {
      const parsed = new URL(candidate);
      if (
        parsed.protocol === 'https:' &&
        Boolean(parsed.hostname) &&
        !parsed.username &&
        !parsed.password
      ) {
        return parsed.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function normalizeMediaUrl(
  url: string | null | undefined,
): string | null {
  if (!url || hasControlChars(url)) return null;
  const trimmed = url.trim();
  if (
    !trimmed ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /%5c/i.test(trimmed)
  ) {
    return null;
  }

  const rewritten = rewriteLocalMinioUrl(trimmed);
  if (
    rewritten.startsWith('/') &&
    !rewritten.startsWith('//') &&
    !TRAVERSAL_SEGMENT_RE.test(rewritten)
  ) {
    return rewritten;
  }
  if (rewritten.startsWith('http://') || rewritten.startsWith('https://')) {
    return rewritten;
  }

  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function rewriteMinioUrlsDeep<T>(input: T): T {
  if (typeof input === 'string') {
    return (
      isRewritableLocalStorageUrl(input) ? rewriteLocalMinioUrl(input) : input
    ) as unknown as T;
  }
  if (Array.isArray(input)) {
    let changed = false;
    const mapped = input.map((item) => {
      const next = rewriteMinioUrlsDeep(item);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? mapped : input) as unknown as T;
  }
  if (isPlainObject(input)) {
    let changed = false;
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      const next = rewriteMinioUrlsDeep(value);
      if (next !== value) changed = true;
      copy[key] = next;
    }
    return (changed ? copy : input) as T;
  }
  return input;
}
