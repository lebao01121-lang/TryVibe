import { YAME_FREESHIP_THRESHOLD_VND } from '@atelier/contracts';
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

export const SERVICE_NAME = '@atelier/cart-outfit';
export const BOUNDED_CONTEXT = 'cart-outfit';
export const DEFAULT_PORT = 4005;
export const DATABASE_ENV_VAR = 'CART_DATABASE_URL';
export const EXPECTED_DATABASE_NAME = 'cart_db';
export const CART_REDIS_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days = 2,592,000s
export const FREE_SHIP_THRESHOLD_VND = YAME_FREESHIP_THRESHOLD_VND;

const DEFAULT_CART_DATABASE_URL =
  'postgresql://svc_cart:Atelier_Cart2026!@127.0.0.1:5432/cart_db?schema=public';

export interface CartOutfitConfig {
  serviceName: string;
  boundedContext: string;
  port: number;
  nodeEnv: string;
  cartRedisTtlSeconds: number;
  freeShipThresholdVnd: number;
  internalServiceSecret: string;
  corsAllowedOrigins: string[];
  database: {
    envVar: string;
    url: string;
    configured: boolean;
    targetDatabase: string;
    host: string;
    port: number;
  };
  infra: {
    redisUrl: string;
    redisConfigured: boolean;
    rabbitmqConfigured: boolean;
  };
  upstreams: {
    catalogServiceUrl: string;
    inventoryServiceUrl: string;
    paymentPromoServiceUrl: string;
  };
}

export function loadCartOutfitConfig(): CartOutfitConfig {
  loadRootEnv();

  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const database = parseIsolatedDatabaseTarget(
    process.env.CART_DATABASE_URL,
    DEFAULT_CART_DATABASE_URL,
    EXPECTED_DATABASE_NAME,
    DATABASE_ENV_VAR,
  );
  const internalServiceSecret =
    process.env.INTERNAL_SERVICE_SECRET?.trim() || 'Atelier_Internal_Svc_2026!';
  const redisUrl =
    process.env.REDIS_URL?.trim() || 'redis://:Atelier_Redis2026!@127.0.0.1:6379';
  const catalogServiceUrl = (
    process.env.CATALOG_SERVICE_URL?.trim() || 'http://127.0.0.1:4002'
  ).replace(/\/+$/, '');
  const inventoryServiceUrl = (
    process.env.INVENTORY_SERVICE_URL?.trim() || 'http://127.0.0.1:4004'
  ).replace(/\/+$/, '');
  const paymentPromoServiceUrl = (
    process.env.PAYMENT_PROMO_SERVICE_URL?.trim() || 'http://127.0.0.1:4007'
  ).replace(/\/+$/, '');

  if (isProductionRuntime(nodeEnv)) {
    const violations: string[] = [];
    if (
      !process.env.INTERNAL_SERVICE_SECRET?.trim() ||
      internalServiceSecret === 'Atelier_Internal_Svc_2026!' ||
      internalServiceSecret.length < 16
    ) {
      violations.push('INTERNAL_SERVICE_SECRET');
    }
    if (!database.configured || database.url.includes('Atelier_Cart2026!')) {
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
      process.env.CART_OUTFIT_PORT ?? process.env.PORT,
      DEFAULT_PORT,
      SERVICE_NAME,
    ),
    nodeEnv,
    cartRedisTtlSeconds: CART_REDIS_TTL_SECONDS,
    freeShipThresholdVnd: FREE_SHIP_THRESHOLD_VND,
    internalServiceSecret,
    corsAllowedOrigins: parseCorsOrigins(
      process.env.CORS_ALLOWED_ORIGINS,
      DEFAULT_LOCAL_CORS_ORIGINS,
    ),
    database,
    infra: {
      redisUrl,
      redisConfigured: Boolean(process.env.REDIS_URL?.trim()),
      rabbitmqConfigured: Boolean(process.env.RABBITMQ_URL?.trim()),
    },
    upstreams: {
      catalogServiceUrl,
      inventoryServiceUrl,
      paymentPromoServiceUrl,
    },
  };
}

export const CART_CONFIG_TOKEN = 'CART_CONFIG_TOKEN';
