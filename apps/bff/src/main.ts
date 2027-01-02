import 'reflect-metadata';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { HTTP_HEADERS } from '@atelier/contracts';
import {
  correlationIdMiddleware,
  createLogger,
  createPrometheusHttpMiddleware,
  getOrCreateMetricsRegistry,
  initOpenTelemetry,
  shutdownOpenTelemetry,
  TRACEPARENT_HEADER,
} from '@atelier/observability';
import { AppModule } from './app.module';
import { BffGlobalExceptionFilter } from './common/bff-exception.filter';
import {
  createHttpCompressionMiddleware,
  isAllowedNonProdRemotePortalOrigin,
} from './common/http-compression.middleware';
import { isProductionRuntime, loadBffConfig } from './config/env';
import { createSecurityHeadersMiddleware } from './security/security-headers.middleware';

async function bootstrap(): Promise<void> {
  const config = loadBffConfig();
  const logger = createLogger(config.serviceName);

  const otel = initOpenTelemetry({
    serviceName: 'bff',
    serviceVersion: '3.1.0',
    environment: config.nodeEnv,
  });
  const metricsRegistry = getOrCreateMetricsRegistry('bff');

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn'],
    bodyParser: false,
  });

  const isProd = isProductionRuntime(config.nodeEnv, config.appEnv);
  const effectiveCorsNodeEnv = isProd ? 'production' : config.nodeEnv;

  app.useGlobalFilters(
    new BffGlobalExceptionFilter(config.serviceName, isProd, logger),
  );
  app.disable('x-powered-by');
  app.use(createSecurityHeadersMiddleware(effectiveCorsNodeEnv));

  app.useBodyParser('json', {
    limit: '30mb',
    verify: (req: IncomingMessage, _res: ServerResponse, buf: Buffer) => {
      (req as IncomingMessage & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  });
  app.useBodyParser('urlencoded', {
    extended: true,
    limit: '30mb',
    verify: (req: IncomingMessage, _res: ServerResponse, buf: Buffer) => {
      (req as IncomingMessage & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  });
  app.use(cookieParser());
  app.use(createHttpCompressionMiddleware());
  app.use(correlationIdMiddleware);
  app.use(createPrometheusHttpMiddleware('bff', metricsRegistry));

  const allowedOriginSet = new Set(
    config.corsAllowedOrigins
      .map((origin) => origin.trim().replace(/\/+$/, ''))
      .filter((origin) => origin.length > 0 && origin !== '*'),
  );

  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      const normalizedOrigin = origin.trim().replace(/\/+$/, '');
      if (
        allowedOriginSet.has(normalizedOrigin) ||
        isAllowedNonProdRemotePortalOrigin(normalizedOrigin, effectiveCorsNodeEnv)
      ) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Accept',
      'Content-Type',
      'Origin',
      'X-Requested-With',
      HTTP_HEADERS.AUTHORIZATION,
      HTTP_HEADERS.CORRELATION_ID,
      TRACEPARENT_HEADER,
      HTTP_HEADERS.IDEMPOTENCY_KEY,
      HTTP_HEADERS.CSRF_TOKEN,
      HTTP_HEADERS.GUEST_SESSION_ID,
      HTTP_HEADERS.GUEST_ORDER_TOKEN,
      HTTP_HEADERS.CLIENT_PLATFORM,
      ...(!isProductionRuntime(config.nodeEnv, config.appEnv) ? ['x-load-test-bypass'] : []),
    ],
    exposedHeaders: [
      HTTP_HEADERS.CORRELATION_ID,
      TRACEPARENT_HEADER,
      'X-Cache',
      'X-Cache-Key',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'Retry-After',
    ],
    preflightContinue: false,
    optionsSuccessStatus: 204,
    maxAge: 600,
  });

  app.enableShutdownHooks();
  process.once('SIGTERM', () => {
    void shutdownOpenTelemetry();
  });
  process.once('SIGINT', () => {
    void shutdownOpenTelemetry();
  });

  await app.listen(config.port, process.env.BIND_HOST || '127.0.0.1');

  logger.info(
    {
      port: config.port,
      corsOrigins: config.corsAllowedOrigins,
      realtimeNamespace: '/realtime',
      otelOtlpEnabled: otel.otlpEnabled,
      metricsEndpoint: '/metrics',
      authUpstream: config.upstreams.authCustomerUrl,
      catalogUpstream: config.upstreams.catalogLookbookUrl,
      mediaUpstream: config.upstreams.mediaPipelineUrl,
    },
    'Zero-Trust Fashion Atelier BFF & Socket.io Hub listening',
  );
}

void bootstrap().catch((error: unknown) => {
  const logger = createLogger('@atelier/bff');
  logger.error({ err: error }, 'Failed to bootstrap @atelier/bff');
  process.exit(1);
});
