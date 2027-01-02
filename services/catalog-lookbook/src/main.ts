import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import {
  correlationIdMiddleware,
  createLogger,
  createPrometheusHttpMiddleware,
  createPrometheusMetricsRouteMiddleware,
  initOpenTelemetry,
} from '@atelier/observability';
import { AppModule } from './app.module';
import { CatalogHttpExceptionFilter } from './common/http-exception.filter';
import { loadCatalogLookbookConfig, SERVICE_NAME } from './config/env';

async function bootstrap(): Promise<void> {
  const config = loadCatalogLookbookConfig();
  const logger = createLogger(config.serviceName);
  initOpenTelemetry({ serviceName: 'catalog-lookbook', serviceVersion: '3.1.0' });

  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn'],
  });

  app.use(correlationIdMiddleware);
  app.use(createPrometheusHttpMiddleware('catalog-lookbook'));
  app.use(createPrometheusMetricsRouteMiddleware());
  app.useGlobalFilters(new CatalogHttpExceptionFilter());
  app.enableShutdownHooks();

  await app.listen(config.port, process.env.BIND_HOST || '127.0.0.1');

  logger.info(
    {
      port: config.port,
      boundedContext: config.boundedContext,
      isolatedDatabase: config.database.targetDatabase,
      ragVectorDatabase: config.ragDatabase.targetDatabase,
      meilisearchHost: config.infra.meilisearchHost,
    },
    'Catalog & Lookbook microservice listening',
  );
}

void bootstrap().catch((error: unknown) => {
  const logger = createLogger(SERVICE_NAME);
  logger.error({ err: error }, `Failed to bootstrap ${SERVICE_NAME}`);
  process.exit(1);
});
