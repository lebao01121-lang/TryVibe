import 'reflect-metadata';
import cookieParser from 'cookie-parser';
import { NestFactory } from '@nestjs/core';
import {
  correlationIdMiddleware,
  createLogger,
  createPrometheusHttpMiddleware,
  createPrometheusMetricsRouteMiddleware,
  initOpenTelemetry,
} from '@atelier/observability';
import { AppModule } from './app.module';
import { AtelierExceptionFilter } from './common/api-exception';
import { isProductionRuntime, loadAuthCustomerConfig, SERVICE_NAME } from './config/env';
import { isAllowedNonProdRemoteAuthOrigin } from './services/auth.service';

async function bootstrap(): Promise<void> {
  const config = loadAuthCustomerConfig();
  const logger = createLogger(config.serviceName);
  initOpenTelemetry({ serviceName: 'auth-customer', serviceVersion: '3.1.0' });

  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn'],
  });

  app.use(cookieParser());
  app.use(correlationIdMiddleware);
  app.use(createPrometheusHttpMiddleware('auth-customer'));
  app.use(createPrometheusMetricsRouteMiddleware());
  app.useGlobalFilters(new AtelierExceptionFilter());

  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      const normalized = origin.replace(/\/+$/, '');
      const isProd = isProductionRuntime(config.nodeEnv, config.appEnv);
      const allowed =
        config.security.allowedOrigins.includes(normalized) ||
        isAllowedNonProdRemoteAuthOrigin(normalized, isProd);
      callback(null, allowed);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-CSRF-Token',
      'X-Correlation-Id',
      'traceparent',
      'Idempotency-Key',
      'X-Guest-Session-Id',
    ],
    exposedHeaders: ['X-Correlation-Id', 'traceparent'],
  });

  app.enableShutdownHooks();

  await app.listen(config.port, process.env.BIND_HOST || '127.0.0.1');

  logger.info(
    {
      port: config.port,
      boundedContext: config.boundedContext,
      isolatedDatabase: config.database.targetDatabase,
    },
    'Auth & Customer microservice listening',
  );
}

void bootstrap().catch((error: unknown) => {
  const logger = createLogger(SERVICE_NAME);
  logger.error({ err: error }, `Failed to bootstrap ${SERVICE_NAME}`);
  process.exit(1);
});
