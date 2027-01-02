import { createHash, timingSafeEqual } from 'node:crypto';
import * as nextCache from 'next/cache';
import { NextResponse, type NextRequest } from 'next/server';
import { invalidateStorefrontMemoryCache } from '@/lib/bootstrap';

const DEV_DEFAULT_REVALIDATE_SECRET = 'Atelier_Isr_Revalidate_2026!';
const DEV_DEFAULT_INTERNAL_SERVICE_SECRET = 'Atelier_Internal_Svc_2026!';

const DYNAMIC_ROUTE_SEGMENT_RE =
  /^(?:\[\[\.\.\.[a-zA-Z0-9_]+\]\]|\[\.\.\.[a-zA-Z0-9_]+\]|\[[a-zA-Z0-9_]+\])$/;
const SAFE_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/;

function hasUnsafeChars(value: string): boolean {
  if (value.includes('\\') || /\s/.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isSecretMatchTimingSafe(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function resolveAcceptedSecrets(isProduction: boolean): string[] {
  const candidates = [
    process.env.REVALIDATE_SECRET?.trim() ?? '',
    process.env.INTERNAL_SERVICE_SECRET?.trim() ?? '',
  ].filter((value) => value.length > 0);

  if (isProduction) {
    return Array.from(
      new Set(
        candidates.filter(
          (value) =>
            value !== DEV_DEFAULT_REVALIDATE_SECRET &&
            value !== DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
        ),
      ),
    );
  }

  if (candidates.length > 0) {
    return Array.from(new Set(candidates));
  }

  return [DEV_DEFAULT_REVALIDATE_SECRET];
}

function sanitizeSafeRevalidatePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  if (hasUnsafeChars(trimmed)) return null;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  if (
    trimmed.includes('://') ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return null;
  }

  if (
    hasUnsafeChars(decoded) ||
    !decoded.startsWith('/') ||
    decoded.startsWith('//') ||
    decoded.includes('://') ||
    decoded.includes('?') ||
    decoded.includes('#')
  ) {
    return null;
  }

  const checkSegments = (candidate: string): boolean => {
    const segments = candidate.split('/').slice(1);
    for (const seg of segments) {
      if (seg.length === 0) continue;
      if (DYNAMIC_ROUTE_SEGMENT_RE.test(seg)) continue;
      if (seg === '.' || seg === '..' || seg.includes('..')) {
        return false;
      }
    }
    return true;
  };

  if (!checkSegments(trimmed) || !checkSegments(decoded)) {
    return null;
  }

  if (trimmed.length > 1) {
    const withoutTrailing = trimmed.replace(/\/+$/, '');
    return withoutTrailing.length > 0 ? withoutTrailing : '/';
  }
  return '/';
}

function sanitizeSafeSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160) return null;
  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.includes('%') ||
    hasUnsafeChars(trimmed)
  ) {
    return null;
  }
  if (!SAFE_SLUG_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

interface RevalidateRequestBody {
  tags?: unknown;
  tag?: unknown;
  paths?: unknown;
  path?: unknown;
  slug?: unknown;
  slugs?: unknown;
}

const DEFAULT_REVALIDATE_TAGS = [
  'storefront',
  'catalog',
  'collections',
  'products',
  'rack',
  'bootstrap',
  'occasions',
  'seasons',
] as const;

const DEFAULT_REVALIDATE_PATHS = ['/', '/bo-suu-tap'] as const;

export async function POST(request: NextRequest) {
  const isProduction =
    process.env.NODE_ENV === 'production' ||
    process.env.APP_ENV === 'production';

  const acceptedSecrets = resolveAcceptedSecrets(isProduction);
  if (isProduction && acceptedSecrets.length === 0) {
    return NextResponse.json(
      {
        ok: false,
        revalidated: false,
        error: 'REVALIDATE_SECRET_NOT_CONFIGURED',
      },
      { status: 503 },
    );
  }

  const providedSecret = (
    request.headers.get('x-revalidate-secret') ||
    request.headers.get('x-internal-secret') ||
    ''
  ).trim();

  let matched = false;
  for (const expected of acceptedSecrets) {
    if (isSecretMatchTimingSafe(providedSecret, expected)) {
      matched = true;
    }
  }

  if (!matched) {
    return NextResponse.json(
      {
        ok: false,
        revalidated: false,
        error: 'UNAUTHORIZED_REVALIDATE_SECRET',
      },
      { status: 401 },
    );
  }

  let body: RevalidateRequestBody = {};
  try {
    const parsed = (await request.json()) as unknown;
    body =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as RevalidateRequestBody)
        : {};
  } catch {
    body = {};
  }

  const tagSet = new Set<string>();
  const pathSet = new Set<string>();
  const rejectedPaths: string[] = [];

  if (Array.isArray(body.tags)) {
    for (const t of body.tags) {
      if (typeof t === 'string' && t.trim().length > 0 && t.trim().length <= 128) {
        tagSet.add(t.trim());
      }
    }
  }
  if (
    typeof body.tag === 'string' &&
    body.tag.trim().length > 0 &&
    body.tag.trim().length <= 128
  ) {
    tagSet.add(body.tag.trim());
  }

  if (Array.isArray(body.paths)) {
    for (const p of body.paths) {
      const safePath = sanitizeSafeRevalidatePath(p);
      if (safePath) {
        pathSet.add(safePath);
      } else {
        rejectedPaths.push(String(p));
      }
    }
  }
  if (body.path !== undefined) {
    const safePath = sanitizeSafeRevalidatePath(body.path);
    if (safePath) {
      pathSet.add(safePath);
    } else {
      rejectedPaths.push(String(body.path));
    }
  }

  const slugList: string[] = [];
  if (body.slug !== undefined) {
    const cleanSlug = sanitizeSafeSlug(body.slug);
    if (cleanSlug) {
      slugList.push(cleanSlug);
    } else {
      rejectedPaths.push(String(body.slug));
    }
  }
  if (Array.isArray(body.slugs)) {
    for (const s of body.slugs) {
      const cleanSlug = sanitizeSafeSlug(s);
      if (cleanSlug) {
        slugList.push(cleanSlug);
      } else {
        rejectedPaths.push(String(s));
      }
    }
  }

  if (rejectedPaths.length > 0) {
    return NextResponse.json(
      {
        ok: false,
        revalidated: false,
        error: 'INVALID_REVALIDATE_PATH',
        rejectedPaths,
      },
      { status: 400 },
    );
  }

  if (slugList.length > 0) {
    for (const defaultPath of DEFAULT_REVALIDATE_PATHS) {
      pathSet.add(defaultPath);
    }
    tagSet.add('storefront');
    tagSet.add('catalog');
    tagSet.add('collections');
    tagSet.add('products');
    for (const cleanSlug of slugList) {
      tagSet.add(`product:${cleanSlug}`);
      pathSet.add(`/san-pham/${cleanSlug}`);
    }
  }

  const isDefaultRevalidate = tagSet.size === 0 && pathSet.size === 0;
  if (isDefaultRevalidate) {
    for (const tag of DEFAULT_REVALIDATE_TAGS) {
      tagSet.add(tag);
    }
    for (const path of DEFAULT_REVALIDATE_PATHS) {
      pathSet.add(path);
    }
  } else if (
    tagSet.has('products') ||
    tagSet.has('storefront') ||
    tagSet.has('catalog')
  ) {
    tagSet.add('catalog');
    tagSet.add('collections');
  }

  const revalidatedTags = Array.from(tagSet);
  const revalidatedPaths = Array.from(pathSet);

  invalidateStorefrontMemoryCache(revalidatedTags);
  for (const tag of revalidatedTags) {
    nextCache.revalidateTag(tag);
  }
  for (const path of revalidatedPaths) {
    if (path.includes('[')) {
      nextCache.revalidatePath(path, 'page');
    } else {
      nextCache.revalidatePath(path);
    }
  }

  if (
    isDefaultRevalidate ||
    tagSet.has('products') ||
    tagSet.has('storefront') ||
    tagSet.has('catalog')
  ) {
    nextCache.revalidatePath('/bo-suu-tap/[[...slug]]', 'page');
    nextCache.revalidatePath('/san-pham/[slug]', 'page');
  }

  const revalidatedAt = new Date().toISOString();

  return NextResponse.json(
    {
      ok: true,
      revalidated: true,
      revalidatedPaths,
      revalidatedTags,
      revalidatedAt,
      paths: revalidatedPaths,
      tags: revalidatedTags,
      timestamp: revalidatedAt,
    },
    { status: 200 },
  );
}
