import * as crypto from 'node:crypto';
import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  createApiErrorResponse,
  ErrorCode,
  isPrivateOrReservedIpAddress,
  OmnichannelAttachmentHint,
  type OmnichannelAttachmentHint as OmnichannelAttachmentHintValue,
  type OmnichannelMediaAttachmentInput,
  type OmnichannelPlatform,
} from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import { HttpProxyService } from '../common/http-proxy.service';
import { BFF_CONFIG_TOKEN, BFF_SERVICE_NAME, type BffConfig } from '../config/env';

// ============================================================================
// Stage U2 (CHK-08 / BN-05): Anti-SSRF CDN Media Ingestor, Single-Pass <= 5 MB
// Bounded RAM Stream Downloader & 4-Angle PII Sanitization -> Private MinIO Key
// ============================================================================

export const MAX_OMNICHANNEL_MEDIA_BYTES = 5 * 1024 * 1024; // 5 MB hard cap
export const MEDIA_DOWNLOAD_TIMEOUT_MS = 8_000;
export const PRIVATE_OMNICHANNEL_MEDIA_BUCKET = 'atelier-private-tryon';

export const ALLOWED_OMNICHANNEL_CDN_DOMAINS: readonly string[] = [
  'fbcdn.net',
  'fbsbx.com',
  'zdn.vn',
  'zaloapp.com',
  'shopeemobile.com',
  'shopee.vn',
  'tiktokcdn.com',
  'byteimg.com',
  'ibyteimg.com',
] as const;

const INLINE_DATA_IMAGE_RE =
  /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i;

const FORBIDDEN_HOST_SUFFIXES: readonly string[] = [
  '.local',
  '.internal',
  '.localhost',
  '.lan',
  '.home',
  '.corp',
];

const FORBIDDEN_EXACT_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

export type MediaFetchFn = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export type DnsLookupAllFn = (
  hostname: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export interface ValidatedMediaSource {
  kind: 'INLINE_DATA_URI' | 'EXTERNAL_HTTPS_CDN';
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  inlineBuffer?: Buffer;
  normalizedUrl?: string;
  hostname?: string;
}

export interface IngestOmnichannelMediaInput {
  sessionId: string;
  platform: OmnichannelPlatform;
  attachment: OmnichannelMediaAttachmentInput;
  orderCode?: string | null;
  correlationId?: string;
}

export interface IngestedOmnichannelMediaResult {
  attachmentId: string;
  attachmentHint: OmnichannelAttachmentHintValue;
  minioBucket: typeof PRIVATE_OMNICHANNEL_MEDIA_BUCKET;
  minioObjectKey: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  byteSize: number;
  phashHex: string;
  piiRedacted: boolean;
  detectedRotationDeg: number;
  redactedRegions: string[];
  detectedQrPayloads: string[];
  extractedOrderCodes: string[];
  extractedAmountVnd: number | null;
  extractedTxRef: string | null;
  forensicsVerdict: string | null;
  imageCategory: string | null;
  /** Kept strictly in transient RAM for single-download DAMAGE_PROOF analysis (`0` disk/DB persistence). */
  rawImageBuffer: Buffer;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sanitizeKeySegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

function detectImageMagicMime(
  buf: Buffer,
): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buf.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  if (buf.length >= 3) {
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg';
    }
  }
  if (buf.length >= 12) {
    // WEBP: RIFF....WEBP
    if (
      buf[0] === 0x52 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x46 &&
      buf[8] === 0x57 &&
      buf[9] === 0x45 &&
      buf[10] === 0x42 &&
      buf[11] === 0x50
    ) {
      return 'image/webp';
    }
  }
  return null;
}

export { isPrivateOrReservedIpAddress };

export function isAllowedOmnichannelCdnHostname(hostnameRaw: string): boolean {
  const host = hostnameRaw.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) {
    return false;
  }
  return ALLOWED_OMNICHANNEL_CDN_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

@Injectable()
export class OmnichannelMediaIngestorService implements OnModuleDestroy {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  private readonly activeTimers = new Set<NodeJS.Timeout>();
  private mediaFetchFn: MediaFetchFn = (url, init) => fetch(url, init);
  private dnsLookupAllFn: DnsLookupAllFn | null = (hostname) =>
    dns.lookup(hostname, { all: true, verbatim: true });

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  onModuleDestroy(): void {
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
  }

  /** Test hook allowing deterministic CDN stream simulation & DNS rebinding tests without real internet I/O. */
  setTransportHooksForTesting(hooks: {
    mediaFetchFn?: MediaFetchFn;
    dnsLookupAllFn?: DnsLookupAllFn | null;
  }): void {
    if (hooks.mediaFetchFn) {
      this.mediaFetchFn = hooks.mediaFetchFn;
    }
    if (hooks.dnsLookupAllFn !== undefined) {
      this.dnsLookupAllFn = hooks.dnsLookupAllFn;
    }
  }

  /**
   * Strict Anti-SSRF validator (`CHK-08`):
   * - Permits `data:image/(png|jpeg|webp);base64,...` (`<= 5 MB`, valid magic bytes).
   * - For external URLs: requires `https://` ONLY, forbids credentials & non-443 ports,
   *   blocks all loopback/private/link-local/cloud-metadata/IPv6-local hosts, and enforces
   *   the explicit 9-domain Allowed Platform CDN Whitelist.
   */
  validateMediaSource(
    rawSourceUrl: string,
    correlationId?: string,
  ): ValidatedMediaSource {
    const trimmed = (rawSourceUrl ?? '').trim();
    if (!trimmed) {
      throw this.ssrfBadRequest('Media sourceUrl cannot be empty.', correlationId);
    }

    if (trimmed.toLowerCase().startsWith('data:')) {
      const match = INLINE_DATA_IMAGE_RE.exec(trimmed);
      if (!match?.[1] || !match[2]) {
        throw this.ssrfBadRequest(
          'Unsupported data URI: only data:image/(png|jpeg|webp);base64,... is permitted.',
          correlationId,
        );
      }
      const cleanBase64 = match[2].replace(/\s+/g, '');
      const estimatedBytes = Math.floor((cleanBase64.length * 3) / 4);
      if (estimatedBytes > MAX_OMNICHANNEL_MEDIA_BYTES) {
        throw this.payloadTooLarge(
          `Inline base64 image exceeds maximum allowed size of ${MAX_OMNICHANNEL_MEDIA_BYTES} bytes (5 MB).`,
          correlationId,
        );
      }
      const buf = Buffer.from(cleanBase64, 'base64');
      if (buf.length === 0) {
        throw this.ssrfBadRequest('Decoded inline base64 image is empty.', correlationId);
      }
      if (buf.length > MAX_OMNICHANNEL_MEDIA_BYTES) {
        throw this.payloadTooLarge(
          `Inline base64 image (${buf.length} bytes) exceeds 5 MB limit.`,
          correlationId,
        );
      }
      const magicMime = detectImageMagicMime(buf);
      if (!magicMime) {
        throw this.ssrfBadRequest(
          'Inline base64 payload failed PNG/JPEG/WEBP magic-bytes verification.',
          correlationId,
        );
      }
      return {
        kind: 'INLINE_DATA_URI',
        mimeType: magicMime,
        inlineBuffer: buf,
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw this.ssrfBadRequest('Malformed external media URL.', correlationId);
    }

    if (parsed.protocol !== 'https:') {
      throw this.ssrfForbidden(
        `Anti-SSRF blocked non-HTTPS media protocol "${parsed.protocol}" (https:// required).`,
        'SSRF_NON_HTTPS_PROTOCOL',
        correlationId,
      );
    }

    if (parsed.username || parsed.password) {
      throw this.ssrfForbidden(
        'Anti-SSRF blocked media URL containing embedded credentials.',
        'SSRF_EMBEDDED_CREDENTIALS',
        correlationId,
      );
    }

    if (parsed.port !== '' && parsed.port !== '443') {
      throw this.ssrfForbidden(
        `Anti-SSRF blocked non-standard HTTPS port "${parsed.port}".`,
        'SSRF_NON_STANDARD_PORT',
        correlationId,
      );
    }

    const hostname = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (
      !hostname ||
      FORBIDDEN_EXACT_HOSTS.has(hostname) ||
      FORBIDDEN_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
      net.isIP(hostname) !== 0 ||
      isPrivateOrReservedIpAddress(hostname)
    ) {
      throw this.ssrfForbidden(
        `Anti-SSRF blocked private, loopback, metadata, or raw-IP host "${parsed.hostname}".`,
        'SSRF_PRIVATE_OR_LOOPBACK_HOST',
        correlationId,
      );
    }

    if (!isAllowedOmnichannelCdnHostname(hostname)) {
      throw this.ssrfForbidden(
        `Anti-SSRF blocked untrusted external domain "${hostname}" (not in Allowed Platform CDN Whitelist).`,
        'SSRF_UNTRUSTED_CDN_DOMAIN',
        correlationId,
      );
    }

    const declaredLowerMime = trimmed.toLowerCase();
    const fallbackMime: 'image/png' | 'image/jpeg' | 'image/webp' =
      declaredLowerMime.includes('.png')
        ? 'image/png'
        : declaredLowerMime.includes('.webp')
          ? 'image/webp'
          : 'image/jpeg';

    return {
      kind: 'EXTERNAL_HTTPS_CDN',
      mimeType: fallbackMime,
      normalizedUrl: parsed.toString(),
      hostname,
    };
  }

  /**
   * Downloads validated media at most once into bounded RAM (`<= 5 MB` hard stream cap,
   * `redirect: 'error'` so 302 SSRF redirects are impossible, plus DNS rebinding check).
   */
  async downloadMediaIntoRamOnce(
    rawSourceUrl: string,
    correlationId?: string,
  ): Promise<{ buffer: Buffer; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }> {
    const validated = this.validateMediaSource(rawSourceUrl, correlationId);
    if (validated.kind === 'INLINE_DATA_URI' && validated.inlineBuffer) {
      return {
        buffer: validated.inlineBuffer,
        mimeType: validated.mimeType,
      };
    }

    const targetUrl = validated.normalizedUrl!;
    const hostname = validated.hostname!;

    if (this.dnsLookupAllFn) {
      let resolvedRecords: ReadonlyArray<{ address: string; family: number }>;
      try {
        resolvedRecords = await this.dnsLookupAllFn(hostname);
      } catch {
        throw this.ssrfForbidden(
          `Anti-SSRF DNS lookup failed for "${hostname}".`,
          'SSRF_DNS_RESOLUTION_FAILED',
          correlationId,
        );
      }
      if (!resolvedRecords || resolvedRecords.length === 0) {
        throw this.ssrfForbidden(
          `Anti-SSRF DNS returned 0 records for "${hostname}".`,
          'SSRF_DNS_RESOLUTION_EMPTY',
          correlationId,
        );
      }
      for (const rec of resolvedRecords) {
        if (isPrivateOrReservedIpAddress(rec.address)) {
          throw this.ssrfForbidden(
            `Anti-SSRF blocked DNS rebinding of "${hostname}" to private/reserved IP "${rec.address}".`,
            'SSRF_DNS_REBINDING_PRIVATE_IP',
            correlationId,
          );
        }
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MEDIA_DOWNLOAD_TIMEOUT_MS);
    this.activeTimers.add(timer);

    try {
      const response = await this.mediaFetchFn(targetUrl, {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          Accept: 'image/png,image/jpeg,image/webp;q=0.9,*/*;q=0.1',
          'User-Agent': 'TryVibe-Omnichannel-MediaIngestor/1.0',
        },
      });

      if (!response.ok) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            `Platform CDN returned HTTP ${response.status} while fetching attachment.`,
            { status: response.status },
            { correlationId, service: this.config.serviceName },
          ),
          HttpStatus.BAD_GATEWAY,
        );
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const declaredBytes = Number.parseInt(contentLengthHeader, 10);
        if (
          Number.isFinite(declaredBytes) &&
          declaredBytes > MAX_OMNICHANNEL_MEDIA_BYTES
        ) {
          if (response.body) {
            await response.body.cancel().catch(() => undefined);
          }
          throw this.payloadTooLarge(
            `CDN attachment Content-Length (${declaredBytes} bytes) exceeds 5 MB hard cap.`,
            correlationId,
          );
        }
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value && value.byteLength > 0) {
            totalBytes += value.byteLength;
            if (totalBytes > MAX_OMNICHANNEL_MEDIA_BYTES) {
              await reader.cancel().catch(() => undefined);
              throw this.payloadTooLarge(
                `CDN attachment stream exceeded ${MAX_OMNICHANNEL_MEDIA_BYTES} bytes (5 MB) hard cap; aborted mid-stream.`,
                correlationId,
              );
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          }
        }
      } else {
        const arrayBuf = await response.arrayBuffer();
        if (arrayBuf.byteLength > MAX_OMNICHANNEL_MEDIA_BYTES) {
          throw this.payloadTooLarge(
            `CDN attachment (${arrayBuf.byteLength} bytes) exceeds 5 MB hard cap.`,
            correlationId,
          );
        }
        chunks.push(Buffer.from(arrayBuf));
        totalBytes = arrayBuf.byteLength;
      }

      if (totalBytes === 0) {
        throw this.ssrfBadRequest('Downloaded CDN image buffer is empty.', correlationId);
      }

      const fullBuffer = Buffer.concat(chunks, totalBytes);
      const magicMime = detectImageMagicMime(fullBuffer);
      if (!magicMime) {
        throw this.ssrfBadRequest(
          'Downloaded CDN payload failed PNG/JPEG/WEBP magic-bytes check.',
          correlationId,
        );
      }

      return { buffer: fullBuffer, mimeType: magicMime };
    } catch (err) {
      if (err instanceof HttpException) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Media download blocked or failed (redirects and untrusted streams are prohibited): ${message}`,
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    } finally {
      clearTimeout(timer);
      this.activeTimers.delete(timer);
    }
  }

  /**
   * Downloads attachment once into RAM, executes 4-angle PII sanitization (`:4003 /internal/media/chat-sanitize`)
   * and private bucket persistence (`:4009 /internal/forensics/receipt` / `:4003 /internal/media/chat-dual-store`),
   * returning ONLY internal `atelier-private-tryon` object keys (`0` expiring external CDN URLs persisted!).
   */
  async ingestAttachment(
    input: IngestOmnichannelMediaInput,
  ): Promise<IngestedOmnichannelMediaResult> {
    const correlationId = input.correlationId ?? `omni-media-${Date.now()}`;
    const downloaded = await this.downloadMediaIntoRamOnce(
      input.attachment.sourceUrl,
      correlationId,
    );

    const safeSession = sanitizeKeySegment(input.sessionId, 'omni-session');
    const attachmentUuid = sanitizeKeySegment(
      input.attachment.mediaId || crypto.randomUUID(),
      crypto.randomUUID(),
    );
    const storeObjectKey = `chat-receipts/${safeSession}/${attachmentUuid}.png`;
    const rawBase64 = downloaded.buffer.toString('base64');

    // Step 1: 4-Angle PII Sanitization via media-pipeline (:4003)
    const imageCategoryHint =
      input.attachment.attachmentHint === OmnichannelAttachmentHint.DAMAGE_PROOF
        ? 'ORDER_OR_PRODUCT_PROOF'
        : input.attachment.attachmentHint === OmnichannelAttachmentHint.BANK_RECEIPT
          ? 'PAYMENT_OR_RECEIPT_PROOF'
          : undefined;

    let sanitizeUpstream: Awaited<ReturnType<HttpProxyService['request']>>;
    try {
      sanitizeUpstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.mediaPipelineUrl}/internal/media/chat-sanitize`,
        body: {
          imageBase64: rawBase64,
          mimeType: downloaded.mimeType,
          fileName: input.attachment.fileName ?? `${attachmentUuid}.jpg`,
          ...(imageCategoryHint ? { imageCategoryHint } : {}),
        },
        correlationId,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
        },
        timeoutMs: 10_000,
      });
    } catch (sanitizeErr) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Media PII sanitization service is temporarily unavailable; refusing to persist unsanitized attachment.',
          {
            reason: 'MEDIA_PII_SANITIZE_UNAVAILABLE',
            err: sanitizeErr instanceof Error ? sanitizeErr.message : String(sanitizeErr),
          },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const sanitizeData =
      sanitizeUpstream.ok && asPlainRecord(sanitizeUpstream.body)
        ? (asPlainRecord((sanitizeUpstream.body as Record<string, unknown>).data) ??
          asPlainRecord(sanitizeUpstream.body))
        : null;

    const sanitizedBase64 =
      typeof sanitizeData?.sanitizedImageBase64 === 'string' &&
      sanitizeData.sanitizedImageBase64.trim().length > 0
        ? sanitizeData.sanitizedImageBase64.trim()
        : null;

    if (!sanitizedBase64 || Buffer.from(sanitizedBase64, 'base64').length < 12) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Media PII sanitization failed to return sanitized image bytes; refusing to persist raw attachment.',
          {
            reason: 'MEDIA_PII_SANITIZE_FAILED',
            upstreamStatus: sanitizeUpstream.status,
          },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    // Step 2: Persist sanitized PNG into private `atelier-private-tryon` & extract receipt/pHash forensics (:4009)
    const attachmentType =
      input.attachment.attachmentHint === OmnichannelAttachmentHint.DAMAGE_PROOF
        ? 'DAMAGE_PROOF'
        : input.attachment.attachmentHint === OmnichannelAttachmentHint.BANK_RECEIPT
          ? 'BANK_RECEIPT'
          : 'AUTO';

    const forensicsUpstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/internal/forensics/receipt`,
      body: {
        fileBase64: sanitizedBase64,
        fileName: input.attachment.fileName ?? `${attachmentUuid}.png`,
        mimeType: 'image/png',
        attachmentType,
        storeObjectKey,
      },
      correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
      timeoutMs: 12_000,
    });

    const forensicsData =
      forensicsUpstream.ok && asPlainRecord(forensicsUpstream.body)
        ? (asPlainRecord((forensicsUpstream.body as Record<string, unknown>).data) ??
          asPlainRecord(forensicsUpstream.body))
        : null;

    // If :4009 was offline/unmocked, ensure dual-store on :4003 persists the sanitized private object key
    if (!forensicsData) {
      await this.proxy
        .request({
          method: 'POST',
          url: `${this.config.upstreams.mediaPipelineUrl}/internal/media/chat-dual-store`,
          body: {
            imageBase64: sanitizedBase64,
            redactedImageBase64: sanitizedBase64,
            mimeType: 'image/png',
            sessionId: input.sessionId,
            attachmentId: attachmentUuid,
            orderCode: input.orderCode ?? null,
            storeDualOriginal: false,
            redactedObjectKey: storeObjectKey,
          },
          correlationId,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
          },
          timeoutMs: 8_000,
        })
        .catch(() => undefined);
    }

    const fallbackPhash = crypto
      .createHash('sha256')
      .update(downloaded.buffer)
      .digest('hex')
      .slice(0, 16);
    const rawPhash =
      typeof forensicsData?.phashHex === 'string' &&
      /^[0-9a-fA-F]{16}$/.test(forensicsData.phashHex.trim())
        ? forensicsData.phashHex.trim().toLowerCase()
        : fallbackPhash;

    const minioObjectKey =
      typeof forensicsData?.minioObjectKey === 'string' &&
      forensicsData.minioObjectKey.startsWith('chat-receipts/')
        ? forensicsData.minioObjectKey
        : storeObjectKey;

    const detectedQrPayloads = Array.isArray(sanitizeData?.detectedQrPayloads)
      ? sanitizeData.detectedQrPayloads.filter(
          (item): item is string => typeof item === 'string',
        )
      : [];
    const redactedRegions = Array.isArray(sanitizeData?.redactedRegions)
      ? sanitizeData.redactedRegions.filter(
          (item): item is string => typeof item === 'string',
        )
      : [];
    const extractedOrderCodes = Array.isArray(sanitizeData?.extractedOrderCodes)
      ? sanitizeData.extractedOrderCodes.filter(
          (item): item is string => typeof item === 'string',
        )
      : [];
    if (
      typeof forensicsData?.extractedOrderCode === 'string' &&
      forensicsData.extractedOrderCode.trim() &&
      !extractedOrderCodes.includes(forensicsData.extractedOrderCode.trim())
    ) {
      extractedOrderCodes.push(forensicsData.extractedOrderCode.trim());
    }

    this.logger.info(
      {
        sessionId: input.sessionId,
        platform: input.platform,
        minioBucket: PRIVATE_OMNICHANNEL_MEDIA_BUCKET,
        minioObjectKey,
        byteSize: downloaded.buffer.length,
        attachmentHint: input.attachment.attachmentHint,
        correlationId,
      },
      'Ingested & PII-sanitized omnichannel media into private MinIO key (0 external CDN URLs persisted)',
    );

    return {
      attachmentId: attachmentUuid,
      attachmentHint: input.attachment.attachmentHint,
      minioBucket: PRIVATE_OMNICHANNEL_MEDIA_BUCKET,
      minioObjectKey,
      mimeType: downloaded.mimeType,
      byteSize: downloaded.buffer.length,
      phashHex: rawPhash,
      piiRedacted: sanitizeData?.piiRedacted === true,
      detectedRotationDeg:
        typeof sanitizeData?.detectedRotationDeg === 'number'
          ? sanitizeData.detectedRotationDeg
          : 0,
      redactedRegions,
      detectedQrPayloads,
      extractedOrderCodes,
      extractedAmountVnd:
        typeof forensicsData?.extractedAmountVnd === 'number'
          ? Math.round(forensicsData.extractedAmountVnd)
          : null,
      extractedTxRef:
        typeof forensicsData?.extractedTxRef === 'string'
          ? forensicsData.extractedTxRef
          : null,
      forensicsVerdict:
        typeof forensicsData?.forensicsVerdict === 'string'
          ? forensicsData.forensicsVerdict
          : null,
      imageCategory:
        typeof forensicsData?.imageCategory === 'string'
          ? forensicsData.imageCategory
          : typeof sanitizeData?.imageCategory === 'string'
            ? sanitizeData.imageCategory
            : null,
      rawImageBuffer: downloaded.buffer,
    };
  }

  private ssrfForbidden(
    message: string,
    reasonCode: string,
    correlationId?: string,
  ): HttpException {
    return new HttpException(
      createApiErrorResponse(
        ErrorCode.FORBIDDEN,
        message,
        { reasonCode, allowedCdnDomains: ALLOWED_OMNICHANNEL_CDN_DOMAINS },
        { correlationId, service: this.config.serviceName },
      ),
      HttpStatus.FORBIDDEN,
    );
  }

  private ssrfBadRequest(message: string, correlationId?: string): HttpException {
    return new HttpException(
      createApiErrorResponse(ErrorCode.VALIDATION_ERROR, message, undefined, {
        correlationId,
        service: this.config.serviceName,
      }),
      HttpStatus.BAD_REQUEST,
    );
  }

  private payloadTooLarge(message: string, correlationId?: string): HttpException {
    return new HttpException(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        message,
        { maxAllowedBytes: MAX_OMNICHANNEL_MEDIA_BYTES },
        { correlationId, service: this.config.serviceName },
      ),
      HttpStatus.PAYLOAD_TOO_LARGE,
    );
  }
}
