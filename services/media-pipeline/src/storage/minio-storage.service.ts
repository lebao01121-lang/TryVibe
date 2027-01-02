import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { Readable } from 'node:stream';
import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createLogger, isProductionRuntime } from '@atelier/observability';
import {
  DEFAULT_ASSETS_BUCKET,
  DEFAULT_DEV_PRIVATE_ENCRYPTION_KEY,
  DEFAULT_PRIVATE_DOCUMENTS_BUCKET,
  MEDIA_CONFIG_TOKEN,
  SERVICE_NAME,
  type MediaPipelineConfig,
} from '../config/env';

export const PRIVATE_OBJECT_ENCRYPTED_MAGIC = Buffer.from('TVE1', 'ascii');
const AES_GCM_NONCE_BYTES = 12;
const AES_GCM_AUTH_TAG_BYTES = 16;

export interface StoredObjectResult {
  buffer: Buffer;
  contentType: string;
  contentLength: number;
  etag?: string;
}

export interface ObjectMetadataResult {
  contentType: string;
  contentLength: number;
  etag?: string;
}

export function parseHttpByteRange(
  rangeHeader: string,
  totalLength: number,
): { start: number; end: number } | 'unsatisfiable' {
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match || totalLength <= 0) {
    return 'unsatisfiable';
  }
  const [, startStr = '', endStr = ''] = match;
  if (startStr === '' && endStr === '') {
    return 'unsatisfiable';
  }
  if (startStr === '') {
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) {
      return 'unsatisfiable';
    }
    return {
      start: Math.max(0, totalLength - suffixLen),
      end: totalLength - 1,
    };
  }
  const start = Number.parseInt(startStr, 10);
  const end =
    endStr === ''
      ? totalLength - 1
      : Math.min(totalLength - 1, Number.parseInt(endStr, 10));
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= totalLength ||
    start > end
  ) {
    return 'unsatisfiable';
  }
  return { start, end };
}

function isS3NotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = err.$metadata?.httpStatusCode;
  const code = err.name ?? err.Code ?? err.code ?? '';
  return (
    status === 404 ||
    code === 'NoSuchKey' ||
    code === 'NotFound' ||
    code === 'NoSuchBucket'
  );
}

function isBucketAlreadyExistsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = err.$metadata?.httpStatusCode;
  const code = err.name ?? err.Code ?? err.code ?? '';
  return (
    status === 409 ||
    code === 'BucketAlreadyOwnedByYou' ||
    code === 'BucketAlreadyExists'
  );
}

async function bodyToBuffer(body: unknown): Promise<Buffer> {
  if (!body) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  const withTransform = body as { transformToByteArray?: () => Promise<Uint8Array> };
  if (typeof withTransform.transformToByteArray === 'function') {
    const arr = await withTransform.transformToByteArray();
    return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
  }
  if (Symbol.asyncIterator in (body as Record<symbol, unknown>)) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array | Buffer | string>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error('Unsupported S3 response body stream type');
}

function bodyToReadableStream(body: unknown): Readable {
  if (!body) {
    return Readable.from(Buffer.alloc(0));
  }
  if (body instanceof Readable) {
    return body;
  }
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    return Readable.from([body]);
  }
  if (Symbol.asyncIterator in (body as Record<symbol, unknown>)) {
    return Readable.from(body as AsyncIterable<Uint8Array | Buffer | string>);
  }
  return Readable.from(
    (async function* () {
      yield await bodyToBuffer(body);
    })(),
  );
}

@Injectable()
export class MinioStorageService implements OnModuleInit {
  private readonly logger = createLogger(SERVICE_NAME);
  private readonly s3Client: S3Client;
  private readonly privateEncryptionKey: Buffer;
  private bucketsInitialized = false;
  private memoryFallbackActive = false;
  private readonly memoryBuckets = new Set<string>();
  private readonly memoryObjects = new Map<string, StoredObjectResult>();

  constructor(@Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaPipelineConfig) {
    const allowFallback = this.isMemoryFallbackAllowed();
    const rawEncSecret =
      this.config.infra.privateObjectEncryptionKey?.trim() ||
      DEFAULT_DEV_PRIVATE_ENCRYPTION_KEY;
    this.privateEncryptionKey = createHash('sha256')
      .update(rawEncSecret, 'utf8')
      .digest();
    this.s3Client = new S3Client({
      endpoint: this.config.infra.minioEndpointUrl,
      forcePathStyle: true,
      region: 'us-east-1',
      maxAttempts: allowFallback ? 1 : 3,
      credentials: {
        accessKeyId: this.config.infra.minioAccessKey,
        secretAccessKey: this.config.infra.minioSecretKey,
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });

    if (process.env.MEDIA_STORAGE_MEMORY_FALLBACK === 'true') {
      this.activateMemoryFallback('MEDIA_STORAGE_MEMORY_FALLBACK=true');
    }
  }

  private isMemoryFallbackAllowed(): boolean {
    if (process.env.MEDIA_STORAGE_MEMORY_FALLBACK === 'true') {
      return true;
    }
    const env = (this.config.nodeEnv || process.env.NODE_ENV || '').trim().toLowerCase();
    return env === 'test' || Boolean(process.env.VITEST);
  }

  private activateMemoryFallback(reason: string): void {
    if (!this.memoryFallbackActive) {
      this.memoryFallbackActive = true;
      for (const bucket of this.getRequiredBuckets()) {
        this.memoryBuckets.add(bucket);
      }
      this.bucketsInitialized = true;
      this.logger.warn(
        {
          endpoint: this.config.infra.minioEndpointUrl,
          buckets: Array.from(this.memoryBuckets),
          reason,
        },
        'MinIO unavailable in test/fallback mode — activated memory-safe object store fallback',
      );
    }
  }

  private memoryKey(bucket: string, key: string): string {
    return `${bucket}::${key}`;
  }

  private isSensitivePrivateObject(bucket: string, key: string): boolean {
    const privateDocsBucket =
      this.config.infra.buckets.privateDocuments || DEFAULT_PRIVATE_DOCUMENTS_BUCKET;
    const privateTryOnBucket = this.config.infra.buckets.privateTryOn;
    const cleanKey = key.trim().replace(/^\/+/, '');
    if (bucket === privateDocsBucket) {
      return true;
    }
    return bucket === privateTryOnBucket && cleanKey.startsWith('chat-');
  }

  private sealObjectBuffer(bucket: string, key: string, data: Buffer): Buffer {
    if (!this.isSensitivePrivateObject(bucket, key)) {
      return data;
    }
    const nonce = randomBytes(AES_GCM_NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.privateEncryptionKey, nonce);
    cipher.setAAD(Buffer.from(`${bucket}/${key}`, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([PRIVATE_OBJECT_ENCRYPTED_MAGIC, nonce, encrypted, authTag]);
  }

  private openObjectBuffer(
    bucket: string,
    key: string,
    data: Buffer,
    options?: { allowUnencryptedStaging?: boolean },
  ): Buffer | null {
    if (!this.isSensitivePrivateObject(bucket, key)) {
      return data;
    }
    const hasMagic =
      data.length >= PRIVATE_OBJECT_ENCRYPTED_MAGIC.length + AES_GCM_NONCE_BYTES + AES_GCM_AUTH_TAG_BYTES &&
      data.subarray(0, PRIVATE_OBJECT_ENCRYPTED_MAGIC.length).equals(PRIVATE_OBJECT_ENCRYPTED_MAGIC);
    if (!hasMagic) {
      if (isProductionRuntime(this.config.nodeEnv) && !options?.allowUnencryptedStaging) {
        this.logger.error(
          { bucket, key },
          'Rejected unencrypted private object in production (missing TVE1 header)',
        );
        return null;
      }
      return data;
    }
    const body = data.subarray(PRIVATE_OBJECT_ENCRYPTED_MAGIC.length);
    const nonce = body.subarray(0, AES_GCM_NONCE_BYTES);
    const authTag = body.subarray(body.length - AES_GCM_AUTH_TAG_BYTES);
    const ciphertext = body.subarray(AES_GCM_NONCE_BYTES, body.length - AES_GCM_AUTH_TAG_BYTES);
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.privateEncryptionKey, nonce);
      decipher.setAAD(Buffer.from(`${bucket}/${key}`, 'utf8'));
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      this.logger.error(
        { bucket, key },
        'Failed to decrypt private object (wrong key or altered ciphertext)',
      );
      return null;
    }
  }

  isUsingMemoryFallback(): boolean {
    return this.memoryFallbackActive;
  }

  getBucketAssets(): string {
    return (
      this.config.infra.bucketAssets ||
      this.config.infra.buckets.assets ||
      DEFAULT_ASSETS_BUCKET
    );
  }

  getRequiredBuckets(): string[] {
    return Array.from(
      new Set(
        [
          this.config.infra.buckets.public,
          this.config.infra.buckets.assets,
          this.config.infra.bucketAssets,
          this.config.infra.buckets.garments,
          this.config.infra.buckets.privateTryOn,
          this.config.infra.buckets.privateDocuments || DEFAULT_PRIVATE_DOCUMENTS_BUCKET,
        ].filter((b): b is string => typeof b === 'string' && b.trim().length > 0),
      ),
    );
  }

  listKnownBuckets(): string[] {
    if (this.memoryFallbackActive) {
      return Array.from(this.memoryBuckets);
    }
    return this.getRequiredBuckets();
  }

  async onModuleInit(): Promise<void> {
    await this.ensureBuckets();
  }

  async ensureBuckets(): Promise<boolean> {
    const requiredBuckets = this.getRequiredBuckets();

    if (this.memoryFallbackActive) {
      for (const bucket of requiredBuckets) {
        this.memoryBuckets.add(bucket);
      }
      this.bucketsInitialized = true;
      return true;
    }

    try {
      for (const bucket of requiredBuckets) {
        try {
          await this.s3Client.send(new HeadBucketCommand({ Bucket: bucket }));
        } catch (headErr: unknown) {
          if (isS3NotFoundError(headErr)) {
            try {
              await this.s3Client.send(new CreateBucketCommand({ Bucket: bucket }));
              this.logger.info({ bucket }, 'Created missing MinIO bucket');
            } catch (createErr: unknown) {
              if (!isBucketAlreadyExistsError(createErr)) {
                throw createErr;
              }
            }
          } else {
            throw headErr;
          }
        }
      }
      this.bucketsInitialized = true;
      this.logger.info(
        {
          endpoint: this.config.infra.minioEndpointUrl,
          buckets: requiredBuckets,
        },
        'MinIO object storage buckets verified',
      );
      return true;
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (this.isMemoryFallbackAllowed()) {
        this.activateMemoryFallback(errMsg);
        return true;
      }
      this.bucketsInitialized = false;
      this.logger.warn(
        {
          endpoint: this.config.infra.minioEndpointUrl,
          err: errMsg,
        },
        'MinIO bucket initialization deferred (storage temporarily unreachable at boot)',
      );
      return false;
    }
  }

  async checkHealth(): Promise<{ ok: boolean; latencyMs: number; detail: string }> {
    const start = Date.now();
    if (this.memoryFallbackActive) {
      return {
        ok: true,
        latencyMs: Date.now() - start,
        detail: `Memory-safe MinIO fallback (${Array.from(this.memoryBuckets).join(', ')}) ready`,
      };
    }
    try {
      if (!this.bucketsInitialized) {
        const initialized = await this.ensureBuckets();
        if (!initialized) {
          return {
            ok: false,
            latencyMs: Date.now() - start,
            detail: `MinIO ${this.config.infra.minioEndpointUrl} unreachable`,
          };
        }
        if (this.memoryFallbackActive) {
          return {
            ok: true,
            latencyMs: Date.now() - start,
            detail: `Memory-safe MinIO fallback (${Array.from(this.memoryBuckets).join(', ')}) ready`,
          };
        }
      } else {
        await this.s3Client.send(
          new HeadBucketCommand({ Bucket: this.config.infra.buckets.public }),
        );
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        detail: `MinIO ${this.config.infra.minioEndpointUrl} (${this.getRequiredBuckets().join(', ')}) ready`,
      };
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (this.isMemoryFallbackAllowed()) {
        this.activateMemoryFallback(errMsg);
        return {
          ok: true,
          latencyMs: Date.now() - start,
          detail: `Memory-safe MinIO fallback (${Array.from(this.memoryBuckets).join(', ')}) ready`,
        };
      }
      this.bucketsInitialized = false;
      return {
        ok: false,
        latencyMs: Date.now() - start,
        detail: errMsg,
      };
    }
  }

  async presignPutObject(
    bucket: string,
    key: string,
    contentType: string,
    expiresInSeconds: number = 300,
  ): Promise<string> {
    if (!this.bucketsInitialized) {
      await this.ensureBuckets();
    }
    if (this.memoryFallbackActive) {
      this.memoryBuckets.add(bucket);
      return `${this.config.infra.minioPublicUrl}/${encodeURIComponent(bucket)}/${key}?memoryFallback=1&expires=${expiresInSeconds}`;
    }
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      ContentType: contentType,
    });
    return getSignedUrl(this.s3Client, command, { expiresIn: expiresInSeconds });
  }

  async putObject(
    bucket: string,
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    if (!this.bucketsInitialized) {
      await this.ensureBuckets();
    }
    const storedBody = this.sealObjectBuffer(bucket, key, body);
    if (this.memoryFallbackActive) {
      this.memoryBuckets.add(bucket);
      this.memoryObjects.set(this.memoryKey(bucket, key), {
        buffer: Buffer.from(storedBody),
        contentType,
        contentLength: storedBody.length,
        etag: `"mem-${storedBody.length}"`,
      });
      return;
    }
    try {
      await this.s3Client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: storedBody,
          ContentType: contentType,
          ContentLength: storedBody.length,
        }),
      );
    } catch (error: unknown) {
      if (this.isMemoryFallbackAllowed()) {
        this.activateMemoryFallback(error instanceof Error ? error.message : String(error));
        this.memoryBuckets.add(bucket);
        this.memoryObjects.set(this.memoryKey(bucket, key), {
          buffer: Buffer.from(storedBody),
          contentType,
          contentLength: storedBody.length,
          etag: `"mem-${storedBody.length}"`,
        });
        return;
      }
      throw error;
    }
  }

  async getObjectWithMeta(
    bucket: string,
    key: string,
    options?: { allowUnencryptedStaging?: boolean },
  ): Promise<StoredObjectResult | null> {
    const decodeResult = (stored: StoredObjectResult): StoredObjectResult | null => {
      const opened = this.openObjectBuffer(bucket, key, stored.buffer, options);
      if (!opened) {
        return null;
      }
      return {
        buffer: opened,
        contentType: stored.contentType,
        contentLength: opened.length,
        etag: stored.etag,
      };
    };

    if (this.memoryFallbackActive) {
      const stored = this.memoryObjects.get(this.memoryKey(bucket, key));
      if (!stored) {
        return null;
      }
      return decodeResult({
        buffer: Buffer.from(stored.buffer),
        contentType: stored.contentType,
        contentLength: stored.contentLength,
        etag: stored.etag,
      });
    }
    try {
      const response = await this.s3Client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
        }),
      );
      const buffer = await bodyToBuffer(response.Body);
      return decodeResult({
        buffer,
        contentType: response.ContentType || 'application/octet-stream',
        contentLength: response.ContentLength ?? buffer.length,
        etag: response.ETag,
      });
    } catch (error: unknown) {
      if (isS3NotFoundError(error)) {
        return null;
      }
      if (this.isMemoryFallbackAllowed()) {
        this.activateMemoryFallback(error instanceof Error ? error.message : String(error));
        const stored = this.memoryObjects.get(this.memoryKey(bucket, key));
        return stored
          ? decodeResult({
              buffer: Buffer.from(stored.buffer),
              contentType: stored.contentType,
              contentLength: stored.contentLength,
              etag: stored.etag,
            })
          : null;
      }
      throw error;
    }
  }

  async headObjectMeta(bucket: string, key: string): Promise<ObjectMetadataResult | null> {
    if (this.memoryFallbackActive) {
      const stored = this.memoryObjects.get(this.memoryKey(bucket, key));
      return stored
        ? {
            contentType: stored.contentType,
            contentLength: stored.buffer.length,
            etag: stored.etag,
          }
        : null;
    }
    try {
      const response = await this.s3Client.send(
        new HeadObjectCommand({
          Bucket: bucket,
          Key: key,
        }),
      );
      return {
        contentType: response.ContentType || 'application/octet-stream',
        contentLength: Number(response.ContentLength ?? 0),
        etag: response.ETag,
      };
    } catch (error: unknown) {
      if (isS3NotFoundError(error)) {
        return null;
      }
      if (this.isMemoryFallbackAllowed()) {
        this.activateMemoryFallback(error instanceof Error ? error.message : String(error));
        const stored = this.memoryObjects.get(this.memoryKey(bucket, key));
        return stored
          ? {
              contentType: stored.contentType,
              contentLength: stored.buffer.length,
              etag: stored.etag,
            }
          : null;
      }
      throw error;
    }
  }

  async openObjectStream(
    bucket: string,
    key: string,
    range?: { start: number; end: number },
  ): Promise<Readable | null> {
    if (this.memoryFallbackActive) {
      const stored = this.memoryObjects.get(this.memoryKey(bucket, key));
      if (!stored) {
        return null;
      }
      const view = range
        ? stored.buffer.subarray(range.start, range.end + 1)
        : stored.buffer;
      return Readable.from([view]);
    }
    try {
      const response = await this.s3Client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
        }),
      );
      return bodyToReadableStream(response.Body);
    } catch (error: unknown) {
      if (isS3NotFoundError(error)) {
        return null;
      }
      if (this.isMemoryFallbackAllowed()) {
        this.activateMemoryFallback(error instanceof Error ? error.message : String(error));
        const stored = this.memoryObjects.get(this.memoryKey(bucket, key));
        if (!stored) {
          return null;
        }
        const view = range
          ? stored.buffer.subarray(range.start, range.end + 1)
          : stored.buffer;
        return Readable.from([view]);
      }
      throw error;
    }
  }

  async getObjectBuffer(
    bucket: string,
    key: string,
    options?: { allowUnencryptedStaging?: boolean },
  ): Promise<Buffer | null> {
    const result = await this.getObjectWithMeta(bucket, key, options);
    return result ? result.buffer : null;
  }

  async deleteObject(bucket: string, key: string): Promise<void> {
    if (this.memoryFallbackActive) {
      this.memoryObjects.delete(this.memoryKey(bucket, key));
      return;
    }
    try {
      await this.s3Client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: key,
        }),
      );
    } catch (error: unknown) {
      if (this.isMemoryFallbackAllowed()) {
        this.activateMemoryFallback(error instanceof Error ? error.message : String(error));
        this.memoryObjects.delete(this.memoryKey(bucket, key));
        return;
      }
      throw error;
    }
  }
}
