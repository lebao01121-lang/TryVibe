import { hasControlChars } from './common-utils';

export const DEFAULT_STORAGE_ALLOWED_BUCKETS = [
  'atelier-public',
  'atelier-assets',
  'atelier-garments',
] as const;

export const STORAGE_PROXY_SANDBOX_CSP = "default-src 'none'; sandbox";

const DEFAULT_PUBLIC_CACHE_CONTROL =
  'public, max-age=3600, stale-while-revalidate=86400';

const BLOCKED_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
]);

const FORWARDED_REQUEST_HEADERS = [
  'range',
  'if-none-match',
  'if-modified-since',
  'accept',
] as const;

const PASSTHROUGH_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
] as const;

export interface StorageProxyRouteContext {
  params: Promise<{ bucket: string; key: string[] }>;
}

export interface StorageProxyOptions {
  allowedBuckets?: Iterable<string>;
  minioOrigin?: string;
  publicCacheControl?: string;
  fetchFn?: typeof fetch;
}

export interface StorageProxyHandlers {
  GET: (request: Request, context: StorageProxyRouteContext) => Promise<Response>;
  HEAD: (request: Request, context: StorageProxyRouteContext) => Promise<Response>;
}

function hasUnsafeRawPathname(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return (
    lower.includes('..') ||
    lower.includes('%2e%2e') ||
    lower.includes('%2e.') ||
    lower.includes('.%2e') ||
    lower.includes('\\') ||
    lower.includes('%5c') ||
    lower.includes('%00') ||
    hasControlChars(pathname)
  );
}

function isInvalidDecodedSegment(segment: string): boolean {
  return (
    !segment ||
    segment === '.' ||
    segment === '..' ||
    segment.includes('..') ||
    segment.includes('/') ||
    segment.includes('\\') ||
    hasControlChars(segment)
  );
}

function isSafeKeySegment(segment: string): boolean {
  if (isInvalidDecodedSegment(segment)) return false;
  if (segment.includes('%')) {
    try {
      if (isInvalidDecodedSegment(decodeURIComponent(segment))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// V-22: Block unfinalized staging prefix `raw/` (including case/URL-encoded variants) across all public buckets.
// Sanitized `atelier-garments` public paths (`seed/`, `flat/`, `garments/`, `previews/`, `models3d/`, `normalized/`) stay allowed for Storefront/Admin/AI-TryOn.
function isBlockedStagingKey(key: readonly string[]): boolean {
  const first = key[0];
  if (typeof first !== 'string') return true;
  if (first.trim().toLowerCase() === 'raw') return true;
  if (first.includes('%')) {
    try {
      if (decodeURIComponent(first).trim().toLowerCase() === 'raw') return true;
    } catch {
      return true;
    }
  }
  return false;
}

function buildSecurityErrorResponse(
  status: number,
  message: string,
  method: 'GET' | 'HEAD',
): Response {
  return new Response(method === 'HEAD' ? null : message, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Security-Policy': STORAGE_PROXY_SANDBOX_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

export function createStorageProxyHandlers(
  options: StorageProxyOptions = {},
): StorageProxyHandlers {
  const allowedBuckets = new Set<string>(
    options.allowedBuckets ?? DEFAULT_STORAGE_ALLOWED_BUCKETS,
  );
  const publicCacheControl =
    options.publicCacheControl ?? DEFAULT_PUBLIC_CACHE_CONTROL;

  async function proxyStorageRequest(
    request: Request,
    context: StorageProxyRouteContext,
    method: 'GET' | 'HEAD',
  ): Promise<Response> {
    const { bucket, key } = await context.params;

    if (typeof bucket !== 'string' || !allowedBuckets.has(bucket)) {
      return buildSecurityErrorResponse(404, 'Not Found', method);
    }

    let parsedReqUrl: URL;
    try {
      parsedReqUrl = new URL(request.url);
    } catch {
      return buildSecurityErrorResponse(404, 'Not Found', method);
    }

    if (
      hasUnsafeRawPathname(parsedReqUrl.pathname) ||
      !Array.isArray(key) ||
      key.length === 0
    ) {
      return buildSecurityErrorResponse(404, 'Not Found', method);
    }

    for (const segment of key) {
      if (typeof segment !== 'string' || !isSafeKeySegment(segment)) {
        return buildSecurityErrorResponse(404, 'Not Found', method);
      }
    }

    if (isBlockedStagingKey(key)) {
      return buildSecurityErrorResponse(403, 'Forbidden', method);
    }

    const rawOrigin =
      options.minioOrigin ??
      (typeof process !== 'undefined' ? process.env.MINIO_INTERNAL_URL : undefined) ??
      'http://127.0.0.1:9000';
    const minioOrigin = rawOrigin.replace(/\/+$/, '');
    const encodedKey = key.map((segment) => encodeURIComponent(segment)).join('/');
    // V-22: Never forward arbitrary client query strings (?acl, ?versions, ?response-content-type=...) to MinIO for public buckets.
    const upstreamUrlStr = `${minioOrigin}/${bucket}/${encodedKey}`;

    try {
      const expectedOrigin = new URL(minioOrigin).origin;
      if (new URL(upstreamUrlStr).origin !== expectedOrigin) {
        return buildSecurityErrorResponse(404, 'Not Found', method);
      }
    } catch {
      return buildSecurityErrorResponse(502, 'Bad Gateway', method);
    }

    const forwardHeaders = new Headers();
    for (const headerName of FORWARDED_REQUEST_HEADERS) {
      const val = request.headers.get(headerName);
      if (val) forwardHeaders.set(headerName, val);
    }

    const doFetch = options.fetchFn ?? globalThis.fetch;
    let upstreamRes: Response;
    try {
      // Next.js extends Fetch RequestInit with cache:'no-store' beyond @types/node's RequestInit.
      const fetchInit = {
        method,
        headers: forwardHeaders,
        redirect: 'manual',
        cache: 'no-store',
      } as RequestInit;
      upstreamRes = await doFetch(upstreamUrlStr, fetchInit);
    } catch {
      return buildSecurityErrorResponse(502, 'Storage upstream unavailable', method);
    }

    // Never follow or expose upstream 3xx redirects (other than 304 Not Modified)
    if (
      upstreamRes.status >= 300 &&
      upstreamRes.status < 400 &&
      upstreamRes.status !== 304
    ) {
      await upstreamRes.body?.cancel().catch(() => undefined);
      return buildSecurityErrorResponse(502, 'Bad Gateway', method);
    }

    // Return clean sandboxed errors without leaking raw S3 XML payloads
    if (upstreamRes.status === 403 || upstreamRes.status === 404) {
      await upstreamRes.body?.cancel().catch(() => undefined);
      return buildSecurityErrorResponse(
        upstreamRes.status,
        upstreamRes.status === 403 ? 'Forbidden' : 'Not Found',
        method,
      );
    }

    if (upstreamRes.status >= 400) {
      await upstreamRes.body?.cancel().catch(() => undefined);
      return buildSecurityErrorResponse(
        upstreamRes.status >= 500 ? 502 : upstreamRes.status,
        'Storage request failed',
        method,
      );
    }

    const rawContentType =
      upstreamRes.headers.get('content-type') || 'application/octet-stream';
    const mediaType =
      rawContentType.split(';')[0]?.trim().toLowerCase() ||
      'application/octet-stream';

    if (
      BLOCKED_MEDIA_TYPES.has(mediaType) ||
      mediaType.startsWith('text/html') ||
      mediaType.startsWith('image/svg') ||
      mediaType.startsWith('application/xhtml')
    ) {
      await upstreamRes.body?.cancel().catch(() => undefined);
      return buildSecurityErrorResponse(403, 'Forbidden content type', method);
    }

    const responseHeaders = new Headers();
    for (const headerName of PASSTHROUGH_RESPONSE_HEADERS) {
      const val = upstreamRes.headers.get(headerName);
      if (val) responseHeaders.set(headerName, val);
    }

    responseHeaders.set('Content-Security-Policy', STORAGE_PROXY_SANDBOX_CSP);
    responseHeaders.set('X-Content-Type-Options', 'nosniff');
    responseHeaders.set('Cache-Control', publicCacheControl);

    const responseBody =
      method === 'HEAD' || upstreamRes.status === 304 ? null : upstreamRes.body;

    return new Response(responseBody, {
      status: upstreamRes.status,
      headers: responseHeaders,
    });
  }

  return {
    GET: (request, context) => proxyStorageRequest(request, context, 'GET'),
    HEAD: (request, context) => proxyStorageRequest(request, context, 'HEAD'),
  };
}
