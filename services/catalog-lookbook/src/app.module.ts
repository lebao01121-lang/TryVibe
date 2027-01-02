import { Module } from '@nestjs/common';
import { BrandLinesController } from './brand-lines/brand-lines.controller';
import { BrandLinesService } from './brand-lines/brand-lines.service';
import { CatalogController } from './catalog/catalog.controller';
import { CatalogOutboxController } from './catalog/catalog-outbox.controller';
import { CatalogService } from './catalog/catalog.service';
import { CatalogWacSyncConsumer } from './catalog/catalog-wac-sync.consumer';
import { SocialFeedsController } from './catalog/social-feeds.controller';
import { ChannelListingsController } from './channel-listings/channel-listings.controller';
import { ChannelListingsService } from './channel-listings/channel-listings.service';
import { CATALOG_CONFIG_TOKEN, loadCatalogLookbookConfig } from './config/env';
import { CatalogDbService } from './db/catalog-db.service';
import { EditorialArticlesController } from './editorial/editorial-articles.controller';
import { EditorialArticlesService } from './editorial/editorial-articles.service';
import { ModelStylingController } from './model-styling/model-styling.controller';
import { ModelStylingService } from './model-styling/model-styling.service';
import { CatalogRagService } from './rag/catalog-rag.service';
import { MeilisearchService } from './search/meilisearch.service';
import { CatalogLookbookController } from './service.controller';

@Module({
  controllers: [
    CatalogLookbookController,
    CatalogController,
    CatalogOutboxController,
    SocialFeedsController,
    EditorialArticlesController,
    BrandLinesController,
    ModelStylingController,
    ChannelListingsController,
  ],
  providers: [
    {
      provide: CATALOG_CONFIG_TOKEN,
      useFactory: () => loadCatalogLookbookConfig(),
    },
    CatalogDbService,
    MeilisearchService,
    CatalogRagService,
    EditorialArticlesService,
    CatalogService,
    BrandLinesService,
    ModelStylingService,
    ChannelListingsService,
    CatalogWacSyncConsumer,
  ],
})
export class AppModule {}
