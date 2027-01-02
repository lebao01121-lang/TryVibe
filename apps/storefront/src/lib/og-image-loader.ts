import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import {
  hasControlChars,
  isPrivateOrReservedIpAddress,
} from '@atelier/contracts';
import { detectImageMimeFromBytes } from './image-binary-guard';

export { isPrivateOrReservedIpAddress };

const MAX_OG_IMAGE_BYTES = 4 * 1024 * 1024;
const OG_FETCH_TIMEOUT_MS = 2500;

/**
 * Trusted public HTTPS media hostnames matching `apps/storefront/next.config.ts`
 * `images.remotePatterns`. Loopback, Docker internal, RFC1918, and cloud metadata
 * targets are strictly blocked to prevent Server-Side Request Forgery (SSRF).
 */
const ALLOWED_OG_EXACT_HOSTNAMES: ReadonlySet<string> = new Set([
  'tryvibe.vn',
  'images.unsplash.com',
  'images.pexels.com',
  'upload.wikimedia.org',
]);

const FORBIDDEN_HOST_SUFFIXES: readonly string[] = [
  '.local',
  '.internal',
  '.localhost',
  '.lan',
  '.home',
  '.corp',
];

export type OgDnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export type OgFetchFn = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface OgImageLoaderDeps {
  dnsLookup?: OgDnsLookupFn;
  fetchFn?: OgFetchFn;
}

export function isTrustedOgMediaHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host.includes('..') || host.startsWith('.')) {
    return false;
  }
  if (net.isIP(host) !== 0 || isPrivateOrReservedIpAddress(host)) {
    return false;
  }
  if (
    host === 'localhost' ||
    FORBIDDEN_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return false;
  }
  if (ALLOWED_OG_EXACT_HOSTNAMES.has(host)) {
    return true;
  }
  if (host.endsWith('.tryvibe.vn') && host.length > '.tryvibe.vn'.length) {
    return true;
  }
  return false;
}

export function validateTrustedOgImageUrl(rawUrl: string): URL | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    return null;
  }
  if (!isTrustedOgMediaHostname(parsed.hostname)) {
    return null;
  }
  return parsed;
}

function detectRasterImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
  const mime = detectImageMimeFromBytes(bytes);
  return mime === 'image/png' || mime === 'image/jpeg' ? mime : null;
}

async function fetchRemoteRasterDataUri(
  url: string,
  deps?: OgImageLoaderDeps,
): Promise<string | null> {
  const parsed = validateTrustedOgImageUrl(url);
  if (!parsed) {
    return null;
  }

  const dnsLookup: OgDnsLookupFn =
    deps?.dnsLookup ??
    ((hostname: string) => dns.lookup(hostname, { all: true, verbatim: true }));

  try {
    const resolved = await dnsLookup(parsed.hostname);
    if (!Array.isArray(resolved) || resolved.length === 0) {
      return null;
    }
    for (const record of resolved) {
      if (!record?.address || isPrivateOrReservedIpAddress(record.address)) {
        return null;
      }
    }
  } catch {
    return null;
  }

  const fetchImpl: OgFetchFn = deps?.fetchFn ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OG_FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(parsed.toString(), {
      signal: controller.signal,
      cache: 'no-store',
      redirect: 'error',
    });
    if (!res.ok) return null;
    const contentLengthHeader = res.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_OG_IMAGE_BYTES) {
        return null;
      }
    }
    const arrayBuffer = await res.arrayBuffer();
    if (
      arrayBuffer.byteLength === 0 ||
      arrayBuffer.byteLength > MAX_OG_IMAGE_BYTES
    ) {
      return null;
    }
    const bytes = new Uint8Array(arrayBuffer);
    const mime = detectRasterImageMime(bytes);
    if (!mime) return null;
    return `data:${mime};base64,${Buffer.from(arrayBuffer).toString('base64')}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Loads a Satori-safe (PNG/JPEG) data URI for Next.js `ImageResponse` from a
 * live product/lookbook/campaign image URL on an allowlisted media host.
 * Returns `null` when unavailable or rejected by SSRF guard so OG routes
 * render a clean Quiet Luxury typographic panel instead of demo imagery.
 */
export async function loadSafeOgImageDataUri(
  remoteUrl: string | null | undefined,
  deps?: OgImageLoaderDeps,
): Promise<string | null> {
  if (!remoteUrl) {
    return null;
  }
  return fetchRemoteRasterDataUri(remoteUrl, deps);
}
