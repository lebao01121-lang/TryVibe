import { Module } from '@nestjs/common';
import { BrandLinesController } from './brand-lines/brand-lines.controller';
import { BrandLinesService } from './brand-lines/brand-lines.service';
import { CatalogController } from './catalog/catalog.controller';
import { CatalogService } from './catalog/catalog.service';
import { CatalogWacSyncConsumer } from './catalog/catalog-wac-sync.consumer';
import { SocialFeedsController } from './catalog/social-feeds.controller';
import { CATALOG_CONFIG_TOKEN, loadCatalogLookbookConfig } from './config/env';
import { CatalogDbService } from './db/catalog-db.service';
import { EditorialArticlesController } from './editorial/editorial-articles.controller';
import { EditorialArticlesService } from './editorial/editorial-articles.service';
import { LookbookHotspotsController } from './lookbooks/lookbook-hotspots.controller';
import { LookbookHotspotsService } from './lookbooks/lookbook-hotspots.service';
import { CatalogRagService } from './rag/catalog-rag.service';
import { MeilisearchService } from './search/meilisearch.service';
import { CatalogLookbookController } from './service.controller';

@Module({
  controllers: [
    CatalogLookbookController,
    CatalogController,
    SocialFeedsController,
    LookbookHotspotsController,
    EditorialArticlesController,
    BrandLinesController,
  ],
  providers: [
    {
      provide: CATALOG_CONFIG_TOKEN,
      useFactory: () => loadCatalogLookbookConfig(),
    },
    CatalogDbService,
    MeilisearchService,
    CatalogRagService,
    LookbookHotspotsService,
    EditorialArticlesService,
    CatalogService,
    BrandLinesService,
    CatalogWacSyncConsumer,
  ],
})
export class AppModule {}
