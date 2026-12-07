import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { AdminBffController } from './admin/admin-bff.controller';
import { AdminBrandLinesController } from './admin/admin-brand-lines.controller';
import { AdminLiveVideoTunnelController } from './admin/admin-live-video-tunnel.controller';
import { AdminOpsController } from './admin/admin-ops.controller';
import { AdminP2Controller } from './admin/admin-p2.controller';
import { AdminPhase5Controller } from './admin/admin-phase5.controller';
import { AdminRagController } from './admin/admin-rag.controller';
import { AdminStage6Controller } from './admin/admin-stage6.controller';
import { AdminStage7TaxController } from './admin/admin-stage7-tax.controller';
import { AdminStage8MarketingController } from './admin/admin-stage8-marketing.controller';
import { AdminStage9aChatbotController } from './admin/admin-stage9a-chatbot.controller';
import { AdminStage9bBiController } from './admin/admin-stage9b-bi.controller';
import {
  ApiAuthBffController,
  AuthProxyService,
  CustomerBffController,
  CustomerProfileApiController,
  StorefrontAuthBffController,
} from './auth/auth-bff.controller';
import { CacheInvalidationService } from './common/cache-invalidation.service';
import { HttpProxyService } from './common/http-proxy.service';
import { BffRedisService } from './common/redis.service';
import { BFF_CONFIG_TOKEN, loadBffConfig } from './config/env';
import { HealthController } from './health/health.controller';
import { InternalRealtimeController } from './realtime/internal-realtime.controller';
import { RealtimeGateway, RootRealtimeGateway } from './realtime/realtime.gateway';
import { AuditLoggerService } from './security/audit-logger.service';
import {
  AdminPortalGuard,
  CsrfOriginGuard,
  CustomerAuthGuard,
  JwtAuthGuard,
  PrivacyConsentAndRoomAuthGuard,
} from './security/guards';
import { JwtVerifierService } from './security/jwt-verifier.service';
import { TieredRateLimitMiddleware } from './security/rate-limit.middleware';
import { BrandLineVitrineService } from './storefront/brand-line-vitrine.service';
import {
  StorefrontAliasBffController,
  StorefrontBffController,
  StorefrontBffService,
} from './storefront/storefront-bff.controller';
import { StorefrontCheckoutController } from './storefront/storefront-checkout.controller';
import { StorefrontCommerceTryOnController } from './storefront/storefront-commerce-tryon.controller';
import {
  CustomerStage7TaxController,
  StorefrontStage7TaxController,
} from './storefront/storefront-stage7-tax.controller';
import {
  CustomerStage8GrowthController,
  StorefrontStage8FeedsAliasController,
  StorefrontStage8GrowthController,
} from './storefront/storefront-stage8-growth.controller';
import { StorefrontStage9aChatController } from './storefront/storefront-stage9a-chat.controller';
import { StorefrontStage9bRecoController } from './storefront/storefront-stage9b-reco.controller';
import {
  ApiPublicWebhooksController,
  PublicWebhooksController,
} from './webhooks/public-webhooks.controller';

@Module({
  controllers: [
    HealthController,
    StorefrontAuthBffController,
    ApiAuthBffController,
    CustomerBffController,
    CustomerStage7TaxController,
    CustomerStage8GrowthController,
    CustomerProfileApiController,
    StorefrontBffController,
    StorefrontAliasBffController,
    StorefrontCommerceTryOnController,
    StorefrontStage7TaxController,
    StorefrontStage8GrowthController,
    StorefrontStage8FeedsAliasController,
    StorefrontStage9aChatController,
    StorefrontStage9bRecoController,
    StorefrontCheckoutController,
    PublicWebhooksController,
    ApiPublicWebhooksController,
    AdminLiveVideoTunnelController,
    AdminBffController,
    AdminBrandLinesController,
    AdminPhase5Controller,
    AdminP2Controller,
    AdminStage6Controller,
    AdminStage7TaxController,
    AdminStage8MarketingController,
    AdminStage9aChatbotController,
    AdminStage9bBiController,
    AdminOpsController,
    AdminRagController,
    InternalRealtimeController,
  ],
  providers: [
    {
      provide: BFF_CONFIG_TOKEN,
      useFactory: () => loadBffConfig(),
    },
    BffRedisService,
    HttpProxyService,
    CacheInvalidationService,
    JwtVerifierService,
    AuditLoggerService,
    AuthProxyService,
    StorefrontBffService,
    BrandLineVitrineService,
    TieredRateLimitMiddleware,
    JwtAuthGuard,
    CustomerAuthGuard,
    CsrfOriginGuard,
    AdminPortalGuard,
    PrivacyConsentAndRoomAuthGuard,
    RealtimeGateway,
    RootRealtimeGateway,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(TieredRateLimitMiddleware).forRoutes('*');
  }
}
