import { createHash, createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { createLogger } from '@atelier/observability';
import {
  PAYMENT_CONFIG_TOKEN,
  resolveMinioDocumentsConfig,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';

export const PRIVATE_DOCUMENTS_BUCKET = 'atelier-documents' as const;
export const MAX_MEMORY_STORE_ENTRIES = 64;

export interface StoredDocumentObject {
  buffer: Buffer;
  contentType: string;
  objectKey: string;
  bucket: string;
  storageBackend: 'MINIO' | 'LOCAL_FALLBACK';
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeS3Path(rawPath: string): string {
  return rawPath
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/');
}

/**
 * Private S3/MinIO storage service for immutable legal tax documents (Purchase Receipt PDFs,
 * Circular 78 E-Invoice XMLs & PDFs) in private bucket `atelier-documents`.
 *
 * Security invariants:
 * - Bucket `atelier-documents` is ALWAYS private (NEVER sets public-read policy).
 * - Uses pure AWS Signature Version 4 (`AWS4-HMAC-SHA256`) over path-style MinIO S3 HTTP.
 * - Cleanly falls back to in-memory + D:-drive isolated temp directory when MinIO is offline
 *   or running inside offline/PGlite unit tests (ZERO bytes ever written to `C:`).
 */
@Injectable()
export class DocumentStorageService implements OnModuleInit {
  private readonly logger = createLogger(`${SERVICE_NAME}:documents`);
  private readonly minioCfg: NonNullable<PaymentPromoConfig['minio']>;
  private readonly memoryStore = new Map<string, { buffer: Buffer; contentType: string }>();
  private bucketVerified = false;
  private minioUnavailableUntilMs = 0;

  constructor(@Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig) {
    this.minioCfg = resolveMinioDocumentsConfig(config);
  }

  getBucketName(): string {
    return this.minioCfg.documentsBucket || PRIVATE_DOCUMENTS_BUCKET;
  }

  getMemoryStoreSize(): number {
    return this.memoryStore.size;
  }

  private putMemoryStore(key: string, body: Buffer, contentType: string): void {
    this.memoryStore.delete(key);
    this.memoryStore.set(key, { buffer: Buffer.from(body), contentType });
    while (this.memoryStore.size > MAX_MEMORY_STORE_ENTRIES) {
      const oldestKey = this.memoryStore.keys().next().value;
      if (oldestKey === undefined) break;
      this.memoryStore.delete(oldestKey);
    }
  }

  async onModuleInit(): Promise<void> {
    if (this.config.nodeEnv === 'test') {
      return;
    }
    await this.ensurePrivateBucket();
  }

  private signS3Request(params: {
    method: 'HEAD' | 'PUT' | 'GET';
    canonicalUri: string;
    body: Buffer;
    contentType?: string;
  }): { url: string; headers: Record<string, string> } {
    const parsed = new URL(this.minioCfg.endpointUrl);
    const host = parsed.host;
    const region = 'us-east-1';
    const service = 's3';

    const now = new Date();
    const amzDate = now
      .toISOString()
      .replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(params.body);

    const headersToSign: Record<string, string> = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (params.contentType) {
      headersToSign['content-type'] = params.contentType;
    }

    const sortedKeys = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedKeys
      .map((k) => `${k}:${headersToSign[k]!.trim()}\n`)
      .join('');
    const signedHeaders = sortedKeys.join(';');

    const canonicalRequest = [
      params.method,
      params.canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.minioCfg.secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, service);
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = createHmac('sha256', kSigning)
      .update(stringToSign, 'utf8')
      .digest('hex');

    const authorization = `AWS4-HMAC-SHA256 Credential=${this.minioCfg.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const requestHeaders: Record<string, string> = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authorization,
    };
    if (params.contentType) {
      requestHeaders['Content-Type'] = params.contentType;
    }

    return {
      url: `${this.minioCfg.endpointUrl}${params.canonicalUri}`,
      headers: requestHeaders,
    };
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = 2_500,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async ensurePrivateBucket(): Promise<boolean> {
    if (this.config.nodeEnv === 'test') {
      return false;
    }
    if (this.bucketVerified) {
      return true;
    }
    if (Date.now() < this.minioUnavailableUntilMs) {
      return false;
    }

    const bucket = this.getBucketName();
    const canonicalUri = encodeS3Path(`/${bucket}`);

    try {
      const headReq = this.signS3Request({
        method: 'HEAD',
        canonicalUri,
        body: Buffer.alloc(0),
      });
      const headRes = await this.fetchWithTimeout(headReq.url, {
        method: 'HEAD',
        headers: headReq.headers,
      });

      if (headRes.status === 200) {
        this.bucketVerified = true;
        return true;
      }

      if (headRes.status === 404) {
        // Create private bucket — NEVER apply any public-read policy!
        const createReq = this.signS3Request({
          method: 'PUT',
          canonicalUri,
          body: Buffer.alloc(0),
        });
        const createRes = await this.fetchWithTimeout(createReq.url, {
          method: 'PUT',
          headers: createReq.headers,
        });
        if (createRes.ok || createRes.status === 409) {
          this.bucketVerified = true;
          this.logger.info(
            { bucket, endpoint: this.minioCfg.endpointUrl },
            'Created private MinIO bucket for tax documents (private-only)',
          );
          return true;
        }
      }

      this.minioUnavailableUntilMs = Date.now() + 30_000;
      return false;
    } catch (error: unknown) {
      this.minioUnavailableUntilMs = Date.now() + 30_000;
      this.logger.warn(
        {
          bucket,
          endpoint: this.minioCfg.endpointUrl,
          err: error instanceof Error ? error.message : String(error),
        },
        'MinIO private bucket unreachable — using isolated D: fallback storage',
      );
      return false;
    }
  }

  private resolveLocalFallbackPath(objectKey: string): string {
    const safeRelative = objectKey
      .replace(/^\/+/, '')
      .replace(/\.\./g, '_')
      .replace(/[^a-zA-Z0-9._/-]/g, '_');
    const root = path.resolve(this.minioCfg.localFallbackDir);
    const full = path.resolve(root, safeRelative);
    if (!full.startsWith(root)) {
      throw new Error(`Invalid object key path traversal rejected: ${objectKey}`);
    }
    return full;
  }

  async putObject(
    objectKey: string,
    body: Buffer,
    contentType: string,
  ): Promise<{ bucket: string; objectKey: string; storageBackend: 'MINIO' | 'LOCAL_FALLBACK' }> {
    const cleanKey = objectKey.replace(/^\/+/, '');
    const bucket = this.getBucketName();

    if (this.config.nodeEnv !== 'test' && (await this.ensurePrivateBucket())) {
      try {
        const canonicalUri = encodeS3Path(`/${bucket}/${cleanKey}`);
        const signed = this.signS3Request({
          method: 'PUT',
          canonicalUri,
          body,
          contentType,
        });
        const res = await this.fetchWithTimeout(
          signed.url,
          {
            method: 'PUT',
            headers: signed.headers,
            body: new Uint8Array(body),
          },
          4_000,
        );
        if (res.ok) {
          this.memoryStore.delete(cleanKey);
          return { bucket, objectKey: cleanKey, storageBackend: 'MINIO' };
        }
        this.logger.warn(
          { bucket, objectKey: cleanKey, status: res.status },
          'MinIO PutObject returned non-OK — persisting to isolated D: fallback',
        );
      } catch (error: unknown) {
        this.minioUnavailableUntilMs = Date.now() + 30_000;
        this.logger.warn(
          {
            bucket,
            objectKey: cleanKey,
            err: error instanceof Error ? error.message : String(error),
          },
          'MinIO PutObject failed — persisting to isolated D: fallback',
        );
      }
    }

    // Bounded in-memory LRU cache only when MinIO is disabled/unavailable (test & local fallback)
    this.putMemoryStore(cleanKey, body, contentType);

    // Isolated D:-drive fallback (never C:)
    try {
      const localPath = this.resolveLocalFallbackPath(cleanKey);
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, body);
    } catch {
      // Bounded memoryStore retains recent buffers
    }

    return { bucket, objectKey: cleanKey, storageBackend: 'LOCAL_FALLBACK' };
  }

  async getObject(objectKey: string): Promise<StoredDocumentObject | null> {
    const cleanKey = objectKey.replace(/^\/+/, '');
    const bucket = this.getBucketName();

    if (this.config.nodeEnv !== 'test' && Date.now() >= this.minioUnavailableUntilMs) {
      try {
        const canonicalUri = encodeS3Path(`/${bucket}/${cleanKey}`);
        const signed = this.signS3Request({
          method: 'GET',
          canonicalUri,
          body: Buffer.alloc(0),
        });
        const res = await this.fetchWithTimeout(
          signed.url,
          {
            method: 'GET',
            headers: signed.headers,
          },
          4_000,
        );
        if (res.ok) {
          const arr = new Uint8Array(await res.arrayBuffer());
          return {
            buffer: Buffer.from(arr),
            contentType:
              res.headers.get('content-type') ||
              (cleanKey.endsWith('.xml') ? 'application/xml; charset=utf-8' : 'application/pdf'),
            objectKey: cleanKey,
            bucket,
            storageBackend: 'MINIO',
          };
        }
      } catch {
        this.minioUnavailableUntilMs = Date.now() + 30_000;
      }
    }

    const mem = this.memoryStore.get(cleanKey);
    if (mem) {
      this.memoryStore.delete(cleanKey);
      this.memoryStore.set(cleanKey, mem);
      return {
        buffer: Buffer.from(mem.buffer),
        contentType: mem.contentType,
        objectKey: cleanKey,
        bucket,
        storageBackend: 'LOCAL_FALLBACK',
      };
    }

    try {
      const localPath = this.resolveLocalFallbackPath(cleanKey);
      if (fs.existsSync(localPath)) {
        const buffer = fs.readFileSync(localPath);
        return {
          buffer,
          contentType: cleanKey.endsWith('.xml')
            ? 'application/xml; charset=utf-8'
            : 'application/pdf',
          objectKey: cleanKey,
          bucket,
          storageBackend: 'LOCAL_FALLBACK',
        };
      }
    } catch {
      return null;
    }

    return null;
  }
}
