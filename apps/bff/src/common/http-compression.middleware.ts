import * as zlib from 'node:zlib';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export const DEFAULT_COMPRESSION_THRESHOLD_BYTES = 1024;

const PRIVATE_IPV4_DOT_PATTERN =
  '(?:10(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}|192\\.168(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){2}|172\\.(?:1[6-9]|2\\d|3[01])(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){2}|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){2})';
const PRIVATE_IPV4_DASH_PATTERN = PRIVATE_IPV4_DOT_PATTERN.replace(/\\\./g, '-');

/**
 * Strict HTTPS VS Code Dev Tunnels origin matcher limited to Storefront (:3000)
 * and Admin Portal (:3001). Never matches plain HTTP, other ports, wildcards,
 * or lookalike domains such as `*.devtunnels.ms.evil.com`.
 */
export const DEV_TUNNEL_ORIGIN_REGEX =
  /^https:\/\/[a-z0-9-]+-(?:3000|3001)(?:\.[a-z0-9-]+)*\.devtunnels\.ms$/i;

/**
 * Non-production private RFC1918 LAN & Tailscale CGNAT IPv4 origins strictly
 * scoped to Storefront (:3000) and Admin Portal (:3001).
 */
export const PRIVATE_LAN_PORTAL_ORIGIN_REGEX = new RegExp(
  `^https?:\\/\\/${PRIVATE_IPV4_DOT_PATTERN}:(?:3000|3001)$`,
  'i',
);

export const PRIVATE_MAGIC_DNS_PORTAL_ORIGIN_REGEX = new RegExp(
  `^https?:\\/\\/(?:${PRIVATE_IPV4_DOT_PATTERN}|${PRIVATE_IPV4_DASH_PATTERN})\\.(?:nip|sslip)\\.io:(?:3000|3001)$`,
  'i',
);

export const TAILSCALE_MAGIC_DNS_PORTAL_ORIGIN_REGEX =
  /^https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net(?::(?:3000|3001))?$/i;

export const MDNS_LOCAL_PORTAL_ORIGIN_REGEX =
  /^https?:\/\/[a-z0-9-]+\.local:(?:3000|3001)$/i;

export type SupportedCompressionEncoding = 'gzip' | 'deflate';

export interface HttpCompressionOptions {
  /** Minimum response payload size in bytes to compress (default: 1024). */
  thresholdBytes?: number;
  /** Zlib compression level (default: zlib.constants.Z_DEFAULT_COMPRESSION). */
  level?: number;
}

const SKIPPED_EXACT_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'text/event-stream',
  'application/pdf',
  'application/octet-stream',
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/x-br',
  'application/wasm',
]);

const SKIPPED_PREFIXES = ['image/', 'video/', 'audio/', 'font/', 'multipart/'] as const;

export function shouldCompressContentType(
  rawContentType: string | number | readonly string[] | undefined,
): boolean {
  if (rawContentType === undefined || rawContentType === null) return false;
  const raw = Array.isArray(rawContentType) ? String(rawContentType[0] ?? '') : String(rawContentType);
  const mime = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime || SKIPPED_EXACT_CONTENT_TYPES.has(mime) || SKIPPED_PREFIXES.some((p) => mime.startsWith(p))) {
    return false;
  }
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime.endsWith('+json') ||
    mime === 'application/javascript' ||
    mime === 'application/x-javascript' ||
    mime === 'application/xml' ||
    mime.endsWith('+xml') ||
    mime === 'application/x-www-form-urlencoded'
  );
}

/**
 * Strictly validates VS Code Dev Tunnel origins for non-production environments.
 * Always fails closed (`false`) when `nodeEnv === 'production'`.
 */
export function isAllowedDevTunnelOrigin(origin: string | undefined, nodeEnv: string): boolean {
  if (!origin || nodeEnv.trim().toLowerCase() === 'production') return false;
  const normalized = origin.trim().replace(/\/+$/, '');
  return normalized.length > 0 && normalized !== '*' && DEV_TUNNEL_ORIGIN_REGEX.test(normalized);
}

/**
 * Allows VS Code Dev Tunnels (`*.devtunnels.ms`), private RFC1918/CGNAT LAN IPv4,
 * private-IP `nip.io`/`sslip.io`, Tailscale MagicDNS (`*.ts.net`), and mDNS (`*.local`)
 * origins scoped to Storefront (`:3000`) / Admin (`:3001`) strictly in non-production runtimes.
 */
export function isAllowedNonProdRemotePortalOrigin(
  origin: string | undefined,
  nodeEnv: string,
): boolean {
  const envLower = nodeEnv.trim().toLowerCase();
  if (!origin || envLower === 'production' || envLower === 'prod') return false;
  const normalized = origin.trim().replace(/\/+$/, '');
  if (!normalized || normalized === '*') return false;
  return (
    DEV_TUNNEL_ORIGIN_REGEX.test(normalized) ||
    PRIVATE_LAN_PORTAL_ORIGIN_REGEX.test(normalized) ||
    PRIVATE_MAGIC_DNS_PORTAL_ORIGIN_REGEX.test(normalized) ||
    TAILSCALE_MAGIC_DNS_PORTAL_ORIGIN_REGEX.test(normalized) ||
    MDNS_LOCAL_PORTAL_ORIGIN_REGEX.test(normalized)
  );
}

/**
 * Negotiates `gzip` (preferred) or `deflate` from `Accept-Encoding`, respecting RFC 9110 `q`-values.
 */
export function negotiateAcceptEncoding(
  acceptEncodingHeader: string | readonly string[] | undefined,
): SupportedCompressionEncoding | null {
  const raw = !acceptEncodingHeader
    ? ''
    : typeof acceptEncodingHeader === 'string'
      ? acceptEncodingHeader
      : acceptEncodingHeader.join(',');
  if (!raw.trim()) return null;

  let gzipQ: number | undefined;
  let deflateQ: number | undefined;
  let wildcardQ: number | undefined;

  for (const part of raw.split(',')) {
    const [rawCoding, ...params] = part.trim().toLowerCase().split(';');
    const coding = rawCoding?.trim();
    if (!coding) continue;
    let q = 1;
    for (const p of params) {
      const trimmed = p.trim();
      if (trimmed.startsWith('q=')) {
        const parsed = Number.parseFloat(trimmed.slice(2).trim());
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      }
    }
    if (coding === 'gzip' || coding === 'x-gzip') gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q);
    else if (coding === 'deflate') deflateQ = deflateQ === undefined ? q : Math.max(deflateQ, q);
    else if (coding === '*') wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
  }

  const effectiveGzip = gzipQ ?? wildcardQ ?? 0;
  const effectiveDeflate = deflateQ ?? wildcardQ ?? 0;
  if (effectiveGzip <= 0 && effectiveDeflate <= 0) return null;
  return effectiveGzip >= effectiveDeflate && effectiveGzip > 0 ? 'gzip' : 'deflate';
}

function isTruthyHeader(value: string | number | readonly string[] | undefined): boolean {
  if (value === undefined || value === null) return false;
  const trimmed = (Array.isArray(value) ? value.join(',') : String(value)).trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== '0' && trimmed !== 'false';
}

function appendVaryAcceptEncoding(res: Response): void {
  if (res.headersSent) return;
  if (typeof res.vary === 'function') {
    res.vary('Accept-Encoding');
    return;
  }
  const existing = res.getHeader('Vary');
  const values = existing
    ? (Array.isArray(existing) ? existing.flatMap((v) => String(v).split(',')) : String(existing).split(','))
        .map((v) => v.trim())
        .filter(Boolean)
    : [];
  if (!values.some((v) => v === '*' || v.toLowerCase() === 'accept-encoding')) {
    res.setHeader('Vary', [...values, 'Accept-Encoding'].join(', '));
  }
}

function toChunkBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer | null {
  if (chunk === undefined || chunk === null) return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return typeof chunk === 'string' ? Buffer.from(chunk, encoding ?? 'utf8') : null;
}

/**
 * Non-blocking `node:zlib` Express HTTP compression middleware (zero external packages).
 * Offloads `gzip`/`deflate` compression of JSON/text payloads `>= thresholdBytes` to the
 * libuv threadpool via async `zlib.gzip` / `zlib.deflate`, while strictly bypassing
 * `HEAD`/`204`/`304`, SSE, `x-no-compression`, pre-encoded payloads, binary media,
 * streaming `res.write`, and `/socket.io` / WebSocket upgrades.
 */
export function createHttpCompressionMiddleware(
  options: HttpCompressionOptions = {},
): RequestHandler {
  const thresholdBytes =
    typeof options.thresholdBytes === 'number' && options.thresholdBytes >= 0
      ? options.thresholdBytes
      : DEFAULT_COMPRESSION_THRESHOLD_BYTES;
  const level =
    typeof options.level === 'number' ? options.level : zlib.constants.Z_DEFAULT_COMPRESSION;

  return (req: Request, res: Response, next: NextFunction): void => {
    const url = req.originalUrl || req.url || '';
    if (
      req.headers.upgrade ||
      url === '/socket.io' ||
      url.startsWith('/socket.io/') ||
      url.startsWith('/socket.io?') ||
      (req.method || '').toUpperCase() === 'HEAD' ||
      isTruthyHeader(req.headers['x-no-compression'])
    ) {
      next();
      return;
    }

    const negotiatedEncoding = negotiateAcceptEncoding(req.headers['accept-encoding']);
    const originalWrite = res.write.bind(res) as (...args: unknown[]) => boolean;
    const originalEnd = res.end.bind(res) as (...args: unknown[]) => Response;
    let streamedViaWrite = false;
    let compressing = false;

    const finish = (body: unknown, enc: BufferEncoding | undefined, cb: (() => void) | undefined): Response => {
      if (body === undefined) return cb ? originalEnd(cb) : originalEnd();
      if (enc !== undefined) return cb ? originalEnd(body, enc, cb) : originalEnd(body, enc);
      return cb ? originalEnd(body, cb) : originalEnd(body);
    };

    res.write = ((...args: unknown[]): boolean => {
      streamedViaWrite = true;
      return originalWrite(...args);
    }) as Response['write'];

    res.end = ((
      chunkOrCb?: unknown,
      encodingOrCb?: BufferEncoding | (() => void),
      cb?: () => void,
    ): Response => {
      const chunk = typeof chunkOrCb === 'function' ? undefined : chunkOrCb;
      const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const callback =
        typeof chunkOrCb === 'function'
          ? (chunkOrCb as () => void)
          : typeof encodingOrCb === 'function'
            ? encodingOrCb
            : typeof cb === 'function'
              ? cb
              : undefined;

      if (compressing) return res;

      const status = res.statusCode ?? 200;
      if (
        streamedViaWrite ||
        res.headersSent ||
        status === 204 ||
        status === 304 ||
        (status >= 100 && status < 200) ||
        isTruthyHeader(res.getHeader('x-no-compression')) ||
        Boolean(res.getHeader('content-encoding')) ||
        !shouldCompressContentType(res.getHeader('content-type'))
      ) {
        return finish(chunk, encoding, callback);
      }

      appendVaryAcceptEncoding(res);
      const rawBuffer = negotiatedEncoding ? toChunkBuffer(chunk, encoding) : null;
      if (!negotiatedEncoding || !rawBuffer || rawBuffer.byteLength < thresholdBytes) {
        return finish(chunk, encoding, callback);
      }

      compressing = true;
      const compressAsync = negotiatedEncoding === 'gzip' ? zlib.gzip : zlib.deflate;
      compressAsync(rawBuffer, { level }, (err, compressed) => {
        if (res.writableEnded || res.destroyed) {
          callback?.();
          return;
        }
        if (err || !compressed || compressed.byteLength >= rawBuffer.byteLength || res.headersSent) {
          finish(chunk, encoding, callback);
          return;
        }
        res.removeHeader('content-length');
        res.setHeader('Content-Encoding', negotiatedEncoding);
        res.setHeader('Content-Length', String(compressed.byteLength));
        const etag = res.getHeader('etag');
        if (typeof etag === 'string' && etag.length > 0 && !etag.startsWith('W/')) {
          res.setHeader('ETag', `W/${etag}`);
        }
        finish(compressed, undefined, callback);
      });
      return res;
    }) as Response['end'];

    next();
  };
}
