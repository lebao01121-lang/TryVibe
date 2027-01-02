import {
  CHAT_PRIVATE_DOCUMENTS_BUCKET,
  parseOptionalBoolean,
} from '@atelier/contracts';
import {
  DEFAULT_LOCAL_CORS_ORIGINS,
  isAllowedCorsOrigin,
  loadRootEnv,
  parseCorsOrigins,
  parseIsolatedDatabaseTarget,
  parseServicePort,
} from '@atelier/db-client';
import { isProductionRuntime } from '@atelier/observability';

export { isAllowedCorsOrigin };

export const SERVICE_NAME = '@atelier/media-pipeline';
export const BOUNDED_CONTEXT = 'media-pipeline';
export const DEFAULT_PORT = 4003;
export const DATABASE_ENV_VAR = 'MEDIA_DATABASE_URL';
export const EXPECTED_DATABASE_NAME = 'media_db';
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB hard limit for images
export const MAX_VIDEO_UPLOAD_BYTES = 25 * 1024 * 1024; // 25MB hard limit for MP4/WebM videos
export const DEFAULT_ASSETS_BUCKET = 'atelier-assets';
export const DEFAULT_PRIVATE_DOCUMENTS_BUCKET = CHAT_PRIVATE_DOCUMENTS_BUCKET;

const DEFAULT_CORS_ORIGINS = [
  ...DEFAULT_LOCAL_CORS_ORIGINS,
  'http://localhost:4003',
  'https://partner.localhost',
] as const;

const DEFAULT_MEDIA_DATABASE_URL =
  'postgresql://svc_media:Atelier_Media2026!@127.0.0.1:5432/media_db?schema=public';
export const DEFAULT_DEV_PRIVATE_ENCRYPTION_KEY = 'tryvibe-tryon-temp-encryption-key-dev';

export interface MediaPipelineConfig {
  serviceName: string;
  boundedContext: string;
  port: number;
  nodeEnv: string;
  publicBaseUrl: string;
  maxUploadBytes: number;
  maxVideoUploadBytes: number;
  corsAllowedOrigins: string[];
  internalServiceSecret: string;
  database: {
    envVar: string;
    url: string;
    configured: boolean;
    targetDatabase: string;
    host: string;
    port: number;
  };
  infra: {
    minioEndpoint: string;
    minioPort: number;
    minioUseSsl: boolean;
    minioEndpointUrl: string;
    minioPublicUrl: string;
    minioAccessKey: string;
    minioSecretKey: string;
    minioConfigured: boolean;
    privateObjectEncryptionKey?: string;
    bucketAssets: string;
    buckets: {
      public: string;
      assets: string;
      garments: string;
      privateTryOn: string;
      privateDocuments: string;
    };
    paymentPromoServiceUrl: string;
    catalogLookbookServiceUrl: string;
    rabbitmqUrl: string;
    rabbitmqConfigured: boolean;
  };
}

export function loadMediaPipelineConfig(): MediaPipelineConfig {
  loadRootEnv();

  const port = parseServicePort(
    process.env.MEDIA_PIPELINE_PORT ?? process.env.PORT,
    DEFAULT_PORT,
    SERVICE_NAME,
  );
  const minioEndpoint = process.env.MINIO_ENDPOINT?.trim() || '127.0.0.1';
  const minioPort = parseServicePort(process.env.MINIO_PORT, 9000, SERVICE_NAME);
  const minioUseSsl = parseOptionalBoolean(process.env.MINIO_USE_SSL, false);
  const minioProtocol = minioUseSsl ? 'https' : 'http';
  const minioEndpointUrl = `${minioProtocol}://${minioEndpoint}:${minioPort}`;
  const minioPublicUrl = (process.env.MINIO_PUBLIC_URL?.trim() || minioEndpointUrl).replace(
    /\/+$/,
    '',
  );
  const minioAccessKey = process.env.MINIO_ROOT_USER?.trim() || 'atelier_minio';
  const minioSecretKey = process.env.MINIO_ROOT_PASSWORD?.trim() || 'Atelier_Minio2026!';
  const publicBaseUrl = (
    process.env.MEDIA_PUBLIC_BASE_URL?.trim() || `http://localhost:${port}/v1/media/public`
  ).replace(/\/+$/, '');
  const rabbitmqUrl =
    process.env.RABBITMQ_URL?.trim() || 'amqp://atelier_mq:Atelier_Mq2026!@127.0.0.1:5672';
  const paymentPromoServiceUrl = (
    process.env.PAYMENT_PROMO_SERVICE_URL?.trim() ||
    `http://127.0.0.1:${parseServicePort(process.env.PAYMENT_PROMO_PORT, 4007, SERVICE_NAME)}`
  ).replace(/\/+$/, '');
  const catalogLookbookServiceUrl = (
    process.env.CATALOG_LOOKBOOK_SERVICE_URL?.trim() ||
    process.env.CATALOG_SERVICE_URL?.trim() ||
    `http://127.0.0.1:${parseServicePort(process.env.CATALOG_LOOKBOOK_PORT ?? process.env.CATALOG_PORT, 4002, SERVICE_NAME)}`
  ).replace(/\/+$/, '');
  const publicBucket = process.env.MINIO_BUCKET_PUBLIC?.trim() || 'atelier-public';
  const privateTryOnBucket =
    process.env.MINIO_BUCKET_PRIVATE_TRYON?.trim() || 'atelier-private-tryon';
  const privateDocumentsBucket =
    process.env.MINIO_BUCKET_DOCUMENTS?.trim() || DEFAULT_PRIVATE_DOCUMENTS_BUCKET;
  const assetsBucket = process.env.MINIO_BUCKET_ASSETS?.trim() || DEFAULT_ASSETS_BUCKET;

  if (assetsBucket === privateTryOnBucket) {
    throw new Error(
      `[${SERVICE_NAME}] Security violation: MINIO_BUCKET_ASSETS must not equal MINIO_BUCKET_PRIVATE_TRYON (${privateTryOnBucket}).`,
    );
  }
  if (assetsBucket === privateDocumentsBucket || publicBucket === privateDocumentsBucket) {
    throw new Error(
      `[${SERVICE_NAME}] Security violation: public/assets buckets must not equal MINIO_BUCKET_DOCUMENTS (${privateDocumentsBucket}).`,
    );
  }

  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const internalServiceSecret =
    process.env.INTERNAL_SERVICE_SECRET?.trim() || 'Atelier_Internal_Svc_2026!';
  const rawPrivateEncryptionKey =
    process.env.TRYON_TEMP_ENCRYPTION_KEY?.trim() ||
    process.env.MEDIA_PRIVATE_ENCRYPTION_KEY?.trim() ||
    '';
  const privateObjectEncryptionKey =
    rawPrivateEncryptionKey || DEFAULT_DEV_PRIVATE_ENCRYPTION_KEY;
  const database = parseIsolatedDatabaseTarget(
    process.env.MEDIA_DATABASE_URL,
    DEFAULT_MEDIA_DATABASE_URL,
    EXPECTED_DATABASE_NAME,
    DATABASE_ENV_VAR,
  );

  if (isProductionRuntime(nodeEnv)) {
    const violations: string[] = [];
    if (
      !process.env.INTERNAL_SERVICE_SECRET?.trim() ||
      internalServiceSecret === 'Atelier_Internal_Svc_2026!' ||
      internalServiceSecret.length < 16
    ) {
      violations.push('INTERNAL_SERVICE_SECRET');
    }
    if (!process.env.MINIO_ROOT_PASSWORD?.trim() || minioSecretKey === 'Atelier_Minio2026!') {
      violations.push('MINIO_ROOT_PASSWORD');
    }
    if (!database.configured || database.url.includes('Atelier_Media2026!')) {
      violations.push(DATABASE_ENV_VAR);
    }
    if (rabbitmqUrl.includes('Atelier_Mq2026!')) {
      violations.push('RABBITMQ_URL');
    }
    if (
      !rawPrivateEncryptionKey ||
      rawPrivateEncryptionKey.length < 32 ||
      rawPrivateEncryptionKey === DEFAULT_DEV_PRIVATE_ENCRYPTION_KEY
    ) {
      violations.push('TRYON_TEMP_ENCRYPTION_KEY');
    }
    if (violations.length > 0) {
      throw new Error(
        `[${SERVICE_NAME}] Production startup blocked: missing or insecure default secret(s): ${violations.join(', ')}.`,
      );
    }
  }

  return {
    serviceName: SERVICE_NAME,
    boundedContext: BOUNDED_CONTEXT,
    port,
    nodeEnv,
    publicBaseUrl,
    maxUploadBytes: MAX_UPLOAD_BYTES,
    maxVideoUploadBytes: MAX_VIDEO_UPLOAD_BYTES,
    corsAllowedOrigins: parseCorsOrigins(
      process.env.CORS_ALLOWED_ORIGINS,
      DEFAULT_CORS_ORIGINS,
    ),
    internalServiceSecret,
    database,
    infra: {
      minioEndpoint,
      minioPort,
      minioUseSsl,
      minioEndpointUrl,
      minioPublicUrl,
      minioAccessKey,
      minioSecretKey,
      minioConfigured: Boolean(
        (process.env.MINIO_ENDPOINT?.trim() || minioEndpoint) &&
          minioAccessKey &&
          minioSecretKey,
      ),
      privateObjectEncryptionKey,
      bucketAssets: assetsBucket,
      buckets: {
        public: publicBucket,
        assets: assetsBucket,
        garments: process.env.MINIO_BUCKET_GARMENTS?.trim() || 'atelier-garments',
        privateTryOn: privateTryOnBucket,
        privateDocuments: privateDocumentsBucket,
      },
      paymentPromoServiceUrl,
      catalogLookbookServiceUrl,
      rabbitmqUrl,
      rabbitmqConfigured: Boolean(process.env.RABBITMQ_URL?.trim()),
    },
  };
}

export const MEDIA_CONFIG_TOKEN = 'MEDIA_CONFIG_TOKEN';
