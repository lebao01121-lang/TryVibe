import { Module } from '@nestjs/common';
import { BiInventoryHealthController } from './bi/bi-inventory-health.controller';
import { BiInventoryHealthService } from './bi/bi-inventory-health.service';
import { INVENTORY_CONFIG_TOKEN, loadInventoryConfig } from './config/env';
import { AdminB2bProcurementController } from './controllers/b2b-procurement.controller';
import { InventoryApiController } from './controllers/inventory.controller';
import { InternalEventsOutboxController } from './controllers/internal-events-outbox.controller';
import { ProcurementController } from './controllers/procurement.controller';
import { ShowroomGeoController } from './controllers/showroom-geo.controller';
import { SupplierOnboardingController } from './controllers/supplier-onboarding.controller';
import { WarehouseTransferController } from './controllers/warehouse-transfer.controller';
import { InventoryDatabaseService } from './infra/database.service';
import { InventoryOutboxEventsWorker } from './infra/outbox-events.worker';
import { InventoryRabbitMqService } from './infra/rabbitmq.service';
import { InventoryRedisService } from './infra/redis.service';
import { InventoryController } from './service.controller';
import { B2bFinanceService } from './services/b2b-finance.service';
import { B2bSourcingService } from './services/b2b-sourcing.service';
import { InventoryService } from './services/inventory.service';
import { ProcurementService } from './services/procurement.service';
import { ShowroomGeoService } from './services/showroom-geo.service';
import { SupplierOnboardingService } from './services/supplier-onboarding.service';
import { WarehouseTransferService } from './services/warehouse-transfer.service';

@Module({
  controllers: [
    InventoryController,
    InventoryApiController,
    InternalEventsOutboxController,
    BiInventoryHealthController,
    WarehouseTransferController,
    ProcurementController,
    ShowroomGeoController,
    AdminB2bProcurementController,
    SupplierOnboardingController,
  ],
  providers: [
    {
      provide: INVENTORY_CONFIG_TOKEN,
      useFactory: () => loadInventoryConfig(),
    },
    InventoryRedisService,
    InventoryRabbitMqService,
    InventoryDatabaseService,
    InventoryService,
    BiInventoryHealthService,
    WarehouseTransferService,
    ProcurementService,
    ShowroomGeoService,
    B2bSourcingService,
    B2bFinanceService,
    SupplierOnboardingService,
    InventoryOutboxEventsWorker,
  ],
})
export class AppModule {}
