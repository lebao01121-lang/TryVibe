import { Module } from '@nestjs/common';
import { BiPnlReportingController } from './bi/bi-pnl-reporting.controller';
import { BiPnlReportingService } from './bi/bi-pnl-reporting.service';
import { UpstreamServicesClient } from './clients/upstream-services.client';
import { loadOrderRmaConfig, ORDER_CONFIG_TOKEN } from './config/env';
import { InStoreReservationController } from './controllers/in-store-reservation.controller';
import { InternalOrderController } from './controllers/internal.controller';
import { OrdersController } from './controllers/orders.controller';
import { RmaController } from './controllers/rma.controller';
import { RuntimeShippingConfigController } from './controllers/runtime-shipping-config.controller';
import { ShippingController } from './controllers/shipping.controller';
import { OrderDbService } from './db/order-db.service';
import { OrderMessagingLifecycleService } from './infra/order-messaging.service';
import { OrderRabbitMqService } from './infra/rabbitmq.service';
import { OrderRmaController } from './service.controller';
import { InStoreReservationService } from './services/in-store-reservation.service';
import { OrderRmaService } from './services/order-rma.service';
import { ReservationExpiryWorker } from './services/reservation-expiry.worker';
import { RuntimeShippingConfigSyncService } from './shipping/runtime-shipping-config-sync.service';
import { ShippingProviderRegistry } from './shipping/shipping-provider.registry';

@Module({
  controllers: [
    OrderRmaController,
    OrdersController,
    RmaController,
    ShippingController,
    InternalOrderController,
    InStoreReservationController,
    RuntimeShippingConfigController,
    BiPnlReportingController,
  ],
  providers: [
    {
      provide: ORDER_CONFIG_TOKEN,
      useFactory: () => loadOrderRmaConfig(),
    },
    OrderDbService,
    OrderRabbitMqService,
    UpstreamServicesClient,
    ShippingProviderRegistry,
    RuntimeShippingConfigSyncService,
    OrderRmaService,
    InStoreReservationService,
    ReservationExpiryWorker,
    BiPnlReportingService,
    OrderMessagingLifecycleService,
  ],
})
export class AppModule {}
