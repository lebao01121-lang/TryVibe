import {
  loadRootEnv as loadMonorepoRootEnv,
  parseIsolatedDatabaseTarget,
  parseServicePort,
} from '@atelier/db-client';
import { isProductionRuntime } from '@atelier/observability';

export const SERVICE_NAME = '@atelier/catalog-lookbook';
export const BOUNDED_CONTEXT = 'catalog-lookbook';
export const DEFAULT_PORT = 4002;
export const DATABASE_ENV_VAR = 'CATALOG_DATABASE_URL';
export const EXPECTED_DATABASE_NAME = 'catalog_db';
export const DEFAULT_CATALOG_DATABASE_URL =
  'postgresql://svc_catalog:Atelier_Cat2026!@127.0.0.1:5432/catalog_db';
export const DEFAULT_RAG_DATABASE_URL =
  'postgresql://svc_rag:Atelier_Rag2026!@127.0.0.1:5432/rag_vector_db';

export interface CatalogLookbookConfig {
  serviceName: string;
  boundedContext: string;
  port: number;
  nodeEnv: string;
  database: {
    envVar: string;
    url: string;
    configured: boolean;
    targetDatabase: string;
    host: string;
    port: number;
  };
  ragDatabase: {
    envVar: string;
    url: string;
    targetDatabase: string;
  };
  infra: {
    meilisearchHost: string;
    meilisearchMasterKey: string;
    meilisearchConfigured: boolean;
    minioEndpoint: string;
    minioPort: number;
    minioRootUser: string;
    minioRootPassword: string;
    minioBucketPublic: string;
    minioBucketGarments: string;
    minioPublicBaseUrl: string;
    mediaServiceUrl: string;
    inventoryServiceUrl?: string;
    notifyReviewServiceUrl: string;
    aiTryOnServiceUrl: string;
    storefrontUrl: string;
    revalidateSecret: string;
    internalServiceSecret: string;
    redisUrl: string;
    rabbitmqConfigured: boolean;
  };
}

let envLoaded = false;

export function loadRootEnv(): void {
  if (envLoaded) {
    return;
  }
  envLoaded = true;
  loadMonorepoRootEnv(__dirname);
}

export function loadCatalogLookbookConfig(): CatalogLookbookConfig {
  loadRootEnv();

  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const isProd = isProductionRuntime(nodeEnv);
  const meilisearchHost = (
    process.env.MEILISEARCH_HOST?.trim() || 'http://127.0.0.1:7700'
  ).replace(/\/+$/, '');
  const rawMeilisearchMasterKey =
    process.env.MEILISEARCH_MASTER_KEY?.trim() || process.env.MEILI_MASTER_KEY?.trim() || '';
  const meilisearchMasterKey = rawMeilisearchMasterKey || (isProd ? '' : 'Atelier_Meili2026!');
  const minioEndpoint = process.env.MINIO_ENDPOINT?.trim() || '127.0.0.1';
  const minioPort = parseServicePort(process.env.MINIO_PORT, 9000, SERVICE_NAME);
  const minioRootUser = process.env.MINIO_ROOT_USER?.trim() || 'atelier_minio';
  const minioRootPassword =
    process.env.MINIO_ROOT_PASSWORD?.trim() || 'Atelier_Minio2026!';
  const minioBucketPublic =
    process.env.MINIO_BUCKET_PUBLIC?.trim() || 'atelier-public';
  const minioBucketGarments =
    process.env.MINIO_BUCKET_GARMENTS?.trim() || 'atelier-garments';
  const minioPublicBaseUrl = (
    process.env.MINIO_PUBLIC_URL?.trim() || `http://127.0.0.1:${minioPort}`
  ).replace(/\/+$/, '');

  const ragUrl =
    process.env.RAG_VECTOR_DATABASE_URL?.trim() || DEFAULT_RAG_DATABASE_URL;

  const database = parseIsolatedDatabaseTarget(
    process.env.CATALOG_DATABASE_URL,
    DEFAULT_CATALOG_DATABASE_URL,
    EXPECTED_DATABASE_NAME,
    DATABASE_ENV_VAR,
  );
  const revalidateSecret =
    process.env.REVALIDATE_SECRET?.trim() || 'Atelier_Isr_Revalidate_2026!';
  const internalServiceSecret =
    process.env.INTERNAL_SERVICE_SECRET?.trim() || 'Atelier_Internal_Svc_2026!';
  const redisUrl =
    process.env.REDIS_URL?.trim() || 'redis://:Atelier_Redis2026!@127.0.0.1:6379';

  if (isProd) {
    const violations: string[] = [];
    if (
      !process.env.INTERNAL_SERVICE_SECRET?.trim() ||
      internalServiceSecret === 'Atelier_Internal_Svc_2026!' ||
      internalServiceSecret.length < 16
    ) {
      violations.push('INTERNAL_SERVICE_SECRET');
    }
    if (
      !process.env.REVALIDATE_SECRET?.trim() ||
      revalidateSecret === 'Atelier_Isr_Revalidate_2026!' ||
      revalidateSecret.length < 16
    ) {
      violations.push('REVALIDATE_SECRET');
    }
    if (
      !rawMeilisearchMasterKey ||
      rawMeilisearchMasterKey.length < 16 ||
      rawMeilisearchMasterKey === 'Atelier_Meili2026!' ||
      rawMeilisearchMasterKey === 'Atelier_Meili_Master_2026_Key' ||
      /^atelier_.*meili.*2026/i.test(rawMeilisearchMasterKey)
    ) {
      violations.push('MEILISEARCH_MASTER_KEY');
    }
    if (!process.env.MINIO_ROOT_PASSWORD?.trim() || minioRootPassword === 'Atelier_Minio2026!') {
      violations.push('MINIO_ROOT_PASSWORD');
    }
    if (!database.configured || database.url.includes('Atelier_Cat2026!')) {
      violations.push(DATABASE_ENV_VAR);
    }
    if (redisUrl.includes('Atelier_Redis2026!')) {
      violations.push('REDIS_URL');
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
    port: parseServicePort(
      process.env.CATALOG_LOOKBOOK_PORT ?? process.env.PORT,
      DEFAULT_PORT,
      SERVICE_NAME,
    ),
    nodeEnv,
    database,
    ragDatabase: {
      envVar: 'RAG_VECTOR_DATABASE_URL',
      url: ragUrl,
      targetDatabase: 'rag_vector_db',
    },
    infra: {
      meilisearchHost,
      meilisearchMasterKey,
      meilisearchConfigured: Boolean(meilisearchHost),
      minioEndpoint,
      minioPort,
      minioRootUser,
      minioRootPassword,
      minioBucketPublic,
      minioBucketGarments,
      minioPublicBaseUrl,
      mediaServiceUrl: (
        process.env.MEDIA_SERVICE_URL?.trim() || 'http://127.0.0.1:4003'
      ).replace(/\/+$/, ''),
      inventoryServiceUrl: (
        process.env.INVENTORY_SERVICE_URL?.trim() || 'http://127.0.0.1:4004'
      ).replace(/\/+$/, ''),
      notifyReviewServiceUrl: (
        process.env.NOTIFY_REVIEW_SERVICE_URL?.trim() || 'http://127.0.0.1:4008'
      ).replace(/\/+$/, ''),
      aiTryOnServiceUrl: (
        process.env.AI_TRYON_SERVICE_URL?.trim() || 'http://127.0.0.1:4009'
      ).replace(/\/+$/, ''),
      storefrontUrl: (
        process.env.STOREFRONT_URL?.trim() || 'http://127.0.0.1:3000'
      ).replace(/\/+$/, ''),
      revalidateSecret,
      internalServiceSecret,
      redisUrl,
      rabbitmqConfigured: Boolean(process.env.RABBITMQ_URL?.trim()),
    },
  };
}

export const CATALOG_CONFIG_TOKEN = 'CATALOG_CONFIG_TOKEN';
