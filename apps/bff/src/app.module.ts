import { Global, Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { AdminAgencySettingsController } from './admin/admin-agency-settings.controller';
import { AgencyConfigSyncService } from './admin/agency-config-sync.service';
import { AdminAiProposalsController } from './admin/admin-ai-proposals.controller';
import { AdminBffController } from './admin/admin-bff.controller';
import { AdminBrandLinesController } from './admin/admin-brand-lines.controller';
import { AdminModelStylingController } from './admin/admin-model-styling.controller';
import { AdminOpsController } from './admin/admin-ops.controller';
import { AdminP2Controller } from './admin/admin-p2.controller';
import { AdminPhase5Controller } from './admin/admin-phase5.controller';
import { AdminRagController } from './admin/admin-rag.controller';
import { AdminStage6Controller } from './admin/admin-stage6.controller';
import { AdminStage7TaxController } from './admin/admin-stage7-tax.controller';
import { AdminStage8MarketingController } from './admin/admin-stage8-marketing.controller';
import { AdminStage9aChatbotController } from './admin/admin-stage9a-chatbot.controller';
import { AdminStage9bBiController } from './admin/admin-stage9b-bi.controller';
import { AdminFinancialReportsController } from './admin/admin-financial-reports.controller';
import { AdminFinancialReportsService } from './admin/admin-financial-reports.service';
import { SupplierOnboardingController } from './admin/supplier-onboarding.controller';
import { SupplierOnboardingService } from './admin/supplier-onboarding.service';
import { BiPnlWaterfallService } from './admin/bi-pnl-waterfall.service';
import {
  AuthProxyService,
  CustomerBffController,
  CustomerProfileApiController,
  StorefrontAuthBffController,
} from './auth/auth-bff.controller';
import { CacheInvalidationService } from './common/cache-invalidation.service';
import { HttpProxyService } from './common/http-proxy.service';
import { PublicOriginLearnerService } from './common/public-origin-learner.service';
import { BffRedisService } from './common/redis.service';
import { BFF_CONFIG_TOKEN, loadBffConfig } from './config/env';
import { HealthController } from './health/health.controller';
import { OmnichannelModule } from './omnichannel/omnichannel.module';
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
import { GuestOrderTokenService } from './security/guest-order-token.service';
import { JwtVerifierService } from './security/jwt-verifier.service';
import { ProgressiveAbuseGuardService } from './security/progressive-abuse-guard.service';
import { TieredRateLimitMiddleware } from './security/rate-limit.middleware';
import { BrandLineVitrineService } from './storefront/brand-line-vitrine.service';
import { CustomerModelStylingController } from './storefront/customer-model-styling.controller';
import { CustomerOrderLegitimacyService } from './storefront/customer-order-legitimacy.service';
import { ModelStylingInventoryService } from './storefront/model-styling-inventory.service';
import { O2OShowroomBffController } from './storefront/o2o-showroom-bff.controller';
import { PublicKolPortalController } from './storefront/public-kol-portal.controller';
import { PublicSupplierPortalController } from './storefront/public-supplier-portal.controller';
import { OrderProofVerificationService } from './storefront/order-proof-verification.service';
import { ReceiptErpCrossCheckService } from './storefront/receipt-erp-crosscheck.service';
import { SizeExchangeBffService } from './storefront/size-exchange-bff.service';
import { StorefrontModelStylingController } from './storefront/storefront-model-styling.controller';
import {
  StorefrontBffController,
  StorefrontBffService,
} from './storefront/storefront-bff.controller';
import {
  StorefrontCheckoutController,
  StorefrontLookupRmaAliasController,
} from './storefront/storefront-checkout.controller';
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
import { PublicWebhooksController } from './webhooks/public-webhooks.controller';

@Global()
@Module({
  imports: [OmnichannelModule],
  controllers: [
    HealthController,
    StorefrontAuthBffController,
    CustomerBffController,
    CustomerModelStylingController,
    CustomerStage7TaxController,
    CustomerStage8GrowthController,
    CustomerProfileApiController,
    StorefrontBffController,
    StorefrontModelStylingController,
    StorefrontCommerceTryOnController,
    StorefrontStage7TaxController,
    StorefrontStage8GrowthController,
    StorefrontStage8FeedsAliasController,
    StorefrontStage9aChatController,
    StorefrontStage9bRecoController,
    StorefrontCheckoutController,
    StorefrontLookupRmaAliasController,
    O2OShowroomBffController,
    PublicSupplierPortalController,
    PublicKolPortalController,
    PublicWebhooksController,
    AdminAgencySettingsController,
    AdminBffController,
    AdminBrandLinesController,
    AdminModelStylingController,
    AdminPhase5Controller,
    AdminP2Controller,
    AdminStage6Controller,
    AdminStage7TaxController,
    AdminStage8MarketingController,
    AdminStage9aChatbotController,
    AdminStage9bBiController,
    AdminFinancialReportsController,
    SupplierOnboardingController,
    AdminAiProposalsController,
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
    PublicOriginLearnerService,
    CacheInvalidationService,
    JwtVerifierService,
    GuestOrderTokenService,
    AuditLoggerService,
    BiPnlWaterfallService,
    AdminFinancialReportsService,
    SupplierOnboardingService,
    ProgressiveAbuseGuardService,
    ReceiptErpCrossCheckService,
    OrderProofVerificationService,
    CustomerOrderLegitimacyService,
    SizeExchangeBffService,
    AuthProxyService,
    AgencyConfigSyncService,
    StorefrontBffService,
    StorefrontCheckoutController,
    BrandLineVitrineService,
    ModelStylingInventoryService,
    TieredRateLimitMiddleware,
    JwtAuthGuard,
    CustomerAuthGuard,
    CsrfOriginGuard,
    AdminPortalGuard,
    PrivacyConsentAndRoomAuthGuard,
    RealtimeGateway,
    RootRealtimeGateway,
  ],
  exports: [
    BFF_CONFIG_TOKEN,
    BffRedisService,
    HttpProxyService,
    PublicOriginLearnerService,
    AuditLoggerService,
    BiPnlWaterfallService,
    AdminFinancialReportsService,
    SupplierOnboardingService,
    JwtVerifierService,
    JwtAuthGuard,
    AdminPortalGuard,
    AgencyConfigSyncService,
    RealtimeGateway,
    RootRealtimeGateway,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(TieredRateLimitMiddleware).forRoutes('*');
  }
}
