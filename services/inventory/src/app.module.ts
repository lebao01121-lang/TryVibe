import { Module } from '@nestjs/common';
import { BiInventoryHealthController } from './bi/bi-inventory-health.controller';
import { BiInventoryHealthService } from './bi/bi-inventory-health.service';
import { INVENTORY_CONFIG_TOKEN, loadInventoryConfig } from './config/env';
import {
  AdminB2bProcurementController,
  PartnerB2bProcurementController,
  PartnerCoreProcurementAliasController,
} from './controllers/b2b-procurement.controller';
import {
  InventoryApiController,
  InventoryInternalController,
} from './controllers/inventory.controller';
import { ProcurementController } from './controllers/procurement.controller';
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
import { WarehouseTransferService } from './services/warehouse-transfer.service';

@Module({
  controllers: [
    InventoryController,
    InventoryApiController,
    InventoryInternalController,
    BiInventoryHealthController,
    WarehouseTransferController,
    ProcurementController,
    AdminB2bProcurementController,
    PartnerB2bProcurementController,
    PartnerCoreProcurementAliasController,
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
    B2bSourcingService,
    B2bFinanceService,
    InventoryOutboxEventsWorker,
  ],
})
export class AppModule {}
