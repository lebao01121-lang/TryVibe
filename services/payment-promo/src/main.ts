import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { HTTP_HEADERS } from '@atelier/contracts';
import {
  correlationIdMiddleware,
  createLogger,
  createPrometheusHttpMiddleware,
  createPrometheusMetricsRouteMiddleware,
  initOpenTelemetry,
  TRACEPARENT_HEADER,
} from '@atelier/observability';
import { AppModule } from './app.module';
import {
  isAllowedCorsOrigin,
  loadPaymentPromoConfig,
  SERVICE_NAME,
} from './config/env';

async function bootstrap(): Promise<void> {
  const config = loadPaymentPromoConfig();
  const logger = createLogger(config.serviceName);
  initOpenTelemetry({ serviceName: 'payment-promo', serviceVersion: '3.1.0' });

  // rawBody: true captures exact raw UTF-8 request bytes onto req.rawBody for HMAC-SHA256 webhook verification
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn'],
    rawBody: true,
  });

  app.useBodyParser('json', { limit: '2mb' });
  app.useBodyParser('urlencoded', { extended: true, limit: '2mb' });
  app.use(correlationIdMiddleware);
  app.use(createPrometheusHttpMiddleware('payment-promo'));
  app.use(createPrometheusMetricsRouteMiddleware());

  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (isAllowedCorsOrigin(origin, config.corsAllowedOrigins, config.nodeEnv)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Accept',
      HTTP_HEADERS.AUTHORIZATION,
      HTTP_HEADERS.CORRELATION_ID,
      HTTP_HEADERS.IDEMPOTENCY_KEY,
      HTTP_HEADERS.CSRF_TOKEN,
      HTTP_HEADERS.GUEST_SESSION_ID,
      TRACEPARENT_HEADER,
      'X-Webhook-Signature',
      'X-Hub-Signature-256',
      'X-Internal-Secret',
      'X-Internal-Service-Secret',
    ],
    exposedHeaders: [HTTP_HEADERS.CORRELATION_ID, TRACEPARENT_HEADER],
  });

  app.enableShutdownHooks();

  await app.listen(config.port, process.env.BIND_HOST || '127.0.0.1');

  logger.info(
    {
      port: config.port,
      boundedContext: config.boundedContext,
      isolatedDatabase: config.database.targetDatabase,
      orderRmaServiceUrl: config.upstreams.orderRmaServiceUrl,
    },
    'Payment & Promotion microservice listening',
  );
}

void bootstrap().catch((error: unknown) => {
  const logger = createLogger(SERVICE_NAME);
  logger.error({ err: error }, `Failed to bootstrap ${SERVICE_NAME}`);
  process.exit(1);
});
