import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { BiPaymentSummaryController } from './bi/bi-payment-summary.controller';
import { BiPaymentSummaryService } from './bi/bi-payment-summary.service';
import { PaymentRedisService } from './cache/payment-redis.service';
import { ApiExceptionFilter } from './common/payment-api.exception';
import { loadPaymentPromoConfig, PAYMENT_CONFIG_TOKEN } from './config/env';
import { PaymentDbService } from './db/payment-db.service';
import { DocumentStorageService } from './documents/document-storage.service';
import { OrderTaxClientService } from './documents/order-tax-client.service';
import { SandboxLocalEInvoiceAdapter } from './einvoice/adapters/sandbox-local.adapter';
import {
  EInvoiceProviderRegistry,
  MisaMeInvoiceAdapter,
  ViettelSInvoiceAdapter,
  VnptInvoiceAdapter,
} from './einvoice/adapters/tvan-production.adapters';
import { EInvoiceController } from './einvoice/einvoice.controller';
import { EInvoiceService } from './einvoice/einvoice.service';
import { AffiliateAttributionController } from './marketing/affiliate-attribution.controller';
import { AffiliateAttributionService } from './marketing/affiliate-attribution.service';
import { CampaignsFlashSaleController } from './marketing/campaigns-flash-sale.controller';
import { CampaignsFlashSaleService } from './marketing/campaigns-flash-sale.service';
import { HeroStageService } from './marketing/hero-stage.service';
import { KolEcosystemService } from './marketing/kol-ecosystem.service';
import { MarketingInternalController } from './marketing/marketing-internal.controller';
import { PaymentEventPublisherService } from './messaging/payment-event-publisher.service';
import { PaymentMessagingLifecycleService } from './messaging/payment-messaging.service';
import { PaymentOutboxEventsController } from './messaging/payment-outbox-events.controller';
import { MomoAdapter } from './payments/adapters/momo.adapter';
import { PayOsAdapter } from './payments/adapters/payos.adapter';
import { SePayAdapter } from './payments/adapters/sepay.adapter';
import { VnpayAdapter } from './payments/adapters/vnpay.adapter';
import { PaymentsController } from './payments/payments.controller';
import { PaymentsService } from './payments/payments.service';
import { CashflowVouchersController } from './payments/cashflow-vouchers.controller';
import { CashflowVouchersService } from './payments/cashflow-vouchers.service';
import { RuntimePaymentConfigSyncService } from './payments/runtime-payment-config-sync.service';
import { RuntimePaymentConfigController } from './payments/runtime-payment-config.controller';
import { PromotionsController } from './promotions/promotions.controller';
import { PromotionsService } from './promotions/promotions.service';
import { ReceiptsController } from './receipts/receipts.controller';
import { ReceiptsService } from './receipts/receipts.service';
import { PaymentPromoController } from './service.controller';

@Module({
  controllers: [
    PaymentPromoController,
    PromotionsController,
    CampaignsFlashSaleController,
    AffiliateAttributionController,
    MarketingInternalController,
    PaymentsController,
    CashflowVouchersController,
    RuntimePaymentConfigController,
    BiPaymentSummaryController,
    ReceiptsController,
    EInvoiceController,
    PaymentOutboxEventsController,
  ],
  providers: [
    {
      provide: PAYMENT_CONFIG_TOKEN,
      useFactory: () => loadPaymentPromoConfig(),
    },
    {
      provide: APP_FILTER,
      useClass: ApiExceptionFilter,
    },
    PaymentDbService,
    PaymentRedisService,
    PaymentEventPublisherService,
    DocumentStorageService,
    OrderTaxClientService,
    ReceiptsService,
    SandboxLocalEInvoiceAdapter,
    MisaMeInvoiceAdapter,
    VnptInvoiceAdapter,
    ViettelSInvoiceAdapter,
    EInvoiceProviderRegistry,
    EInvoiceService,
    PayOsAdapter,
    SePayAdapter,
    VnpayAdapter,
    MomoAdapter,
    PromotionsService,
    CampaignsFlashSaleService,
    HeroStageService,
    AffiliateAttributionService,
    KolEcosystemService,
    PaymentsService,
    CashflowVouchersService,
    RuntimePaymentConfigSyncService,
    BiPaymentSummaryService,
    PaymentMessagingLifecycleService,
  ],
})
export class AppModule {}
