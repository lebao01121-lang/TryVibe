import {
  DEFAULT_LOCAL_CORS_ORIGINS,
  findRepoRoot,
  loadRootEnv as loadWorkspaceRootEnv,
  parseCorsOrigins,
  parseIsolatedDatabaseTarget,
  parsePort,
} from '@atelier/db-client';
import { isProductionRuntime } from '@atelier/observability';

export const SERVICE_NAME = '@atelier/inventory';
export const BOUNDED_CONTEXT = 'inventory';
export const DEFAULT_PORT = 4004;
export const DATABASE_ENV_VAR = 'INVENTORY_DATABASE_URL';
export const EXPECTED_DATABASE_NAME = 'inventory_db';

export const DEFAULT_INVENTORY_DATABASE_URL =
  'postgresql://svc_inventory:Atelier_Inv2026!@127.0.0.1:5432/inventory_db?schema=public';

export const DEFAULT_ALLOWED_ORIGINS = DEFAULT_LOCAL_CORS_ORIGINS;

export interface InventoryConfig {
  serviceName: string;
  boundedContext: string;
  port: number;
  nodeEnv: string;
  repoRoot: string;
  database: {
    envVar: string;
    url: string;
    configured: boolean;
    targetDatabase: string;
    host: string;
    port: number;
  };
  redis: {
    url: string;
    password?: string;
    configured: boolean;
  };
  rabbitmq: {
    url: string;
    configured: boolean;
  };
  internalServiceSecret: string;
  authCustomerServiceUrl: string;
  notifyReviewServiceUrl: string;
  catalogServiceUrl: string;
  orderRmaServiceUrl?: string;
  allowedOrigins: string[];
  expireSweepIntervalMs: number;
  infra: {
    redisConfigured: boolean;
    rabbitmqConfigured: boolean;
  };
}

let envLoaded = false;

export function loadRootEnv(): void {
  if (envLoaded) {
    return;
  }
  envLoaded = true;
  loadWorkspaceRootEnv(__dirname);
}

export function loadInventoryConfig(): InventoryConfig {
  loadRootEnv();
  const repoRoot = findRepoRoot(__dirname);
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const database = parseIsolatedDatabaseTarget(
    process.env.INVENTORY_DATABASE_URL,
    DEFAULT_INVENTORY_DATABASE_URL,
    { envVar: DATABASE_ENV_VAR, expectedDbName: EXPECTED_DATABASE_NAME },
  );
  const redisUrl = process.env.REDIS_URL?.trim() || 'redis://:Atelier_Redis2026!@127.0.0.1:6379';
  const redisPassword = process.env.REDIS_PASSWORD?.trim() || undefined;
  const rabbitmqUrl =
    process.env.RABBITMQ_URL?.trim() || 'amqp://atelier_mq:Atelier_Mq2026!@127.0.0.1:5672';
  const internalServiceSecret =
    process.env.INTERNAL_SERVICE_SECRET?.trim() || 'Atelier_Internal_Svc_2026!';

  if (isProductionRuntime(nodeEnv)) {
    const violations: string[] = [];
    if (
      !process.env.INTERNAL_SERVICE_SECRET?.trim() ||
      internalServiceSecret === 'Atelier_Internal_Svc_2026!' ||
      internalServiceSecret.length < 16
    ) {
      violations.push('INTERNAL_SERVICE_SECRET');
    }
    if (!database.configured || database.url.includes('Atelier_Inv2026!')) {
      violations.push(DATABASE_ENV_VAR);
    }
    if (redisUrl.includes('Atelier_Redis2026!')) {
      violations.push('REDIS_URL');
    }
    if (rabbitmqUrl.includes('Atelier_Mq2026!')) {
      violations.push('RABBITMQ_URL');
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
    port: parsePort(process.env.INVENTORY_PORT ?? process.env.PORT, DEFAULT_PORT, SERVICE_NAME),
    nodeEnv,
    repoRoot,
    database,
    redis: {
      url: redisUrl,
      ...(redisPassword ? { password: redisPassword } : {}),
      configured: Boolean(process.env.REDIS_URL?.trim()),
    },
    rabbitmq: {
      url: rabbitmqUrl,
      configured: Boolean(process.env.RABBITMQ_URL?.trim()),
    },
    internalServiceSecret,
    authCustomerServiceUrl:
      process.env.AUTH_CUSTOMER_SERVICE_URL?.trim() ||
      process.env.AUTH_SERVICE_URL?.trim() ||
      'http://127.0.0.1:4001',
    notifyReviewServiceUrl:
      process.env.NOTIFY_REVIEW_SERVICE_URL?.trim() || 'http://127.0.0.1:4008',
    catalogServiceUrl:
      process.env.CATALOG_LOOKBOOK_SERVICE_URL?.trim() ||
      process.env.CATALOG_SERVICE_URL?.trim() ||
      'http://127.0.0.1:4002',
    orderRmaServiceUrl:
      process.env.ORDER_RMA_SERVICE_URL?.trim() || 'http://127.0.0.1:4006',
    allowedOrigins: parseCorsOrigins(process.env.CORS_ALLOWED_ORIGINS, DEFAULT_ALLOWED_ORIGINS),
    expireSweepIntervalMs: 15_000,
    infra: {
      redisConfigured: Boolean(process.env.REDIS_URL?.trim()),
      rabbitmqConfigured: Boolean(process.env.RABBITMQ_URL?.trim()),
    },
  };
}

export const INVENTORY_CONFIG_TOKEN = 'INVENTORY_CONFIG_TOKEN';
