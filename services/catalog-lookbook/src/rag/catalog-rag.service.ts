import {
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  PgVectorRagStore,
  type HybridRagQueryOutput,
} from '@atelier/ai-harness';
import type { AtelierDbMode } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import {
  CATALOG_CONFIG_TOKEN,
  type CatalogLookbookConfig,
  SERVICE_NAME,
} from '../config/env';

@Injectable()
export class CatalogRagService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(`${SERVICE_NAME}:rag`);
  private readonly store: PgVectorRagStore;
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  private seededCount = 0;

  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
  ) {
    this.store = new PgVectorRagStore({
      databaseUrl: config.ragDatabase.url,
      dbName: config.ragDatabase.targetDatabase,
    });
  }

  async onModuleInit(): Promise<void> {
    // Lazy on-demand RAG: do NOT open PGlite eagerly during :4002 startup (~490 MB RAM saved
    // and avoids competing PGlite file handles against :4010 mcp-copilot).
    this.logger.info(
      {
        dbName: this.config.ragDatabase.targetDatabase,
        lazy: true,
      },
      'Hybrid RAG pgvector store configured in lazy on-demand mode (deferred until first query)',
    );
  }

  public async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try {
          await this.store.ensureInitialized();
          this.seededCount = await this.store.getDocumentCount().catch(() => 0);
          this.initialized = true;
          this.logger.info(
            {
              dbName: this.config.ragDatabase.targetDatabase,
              mode: this.store.getMode(),
              documents: this.seededCount,
            },
            'Hybrid RAG pgvector store lazily initialized on first query',
          );
        } catch (error) {
          this.initPromise = null;
          throw error;
        }
      })();
    }
    await this.initPromise;
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.initialized && !this.initPromise) {
      return;
    }
    if (this.initPromise) {
      await this.initPromise.catch(() => undefined);
    }
    this.initialized = false;
    this.initPromise = null;
    await this.store.close();
  }

  public isInitialized(): boolean {
    return this.initialized;
  }

  public getMode(): AtelierDbMode {
    return this.store.getMode();
  }

  public getDocumentCount(): number {
    return this.seededCount;
  }

  public async query(queryText: string, topK = 5): Promise<HybridRagQueryOutput> {
    await this.ensureInitialized();
    const result = await this.store.queryHybrid(queryText, { topK });
    if (this.seededCount === 0) {
      this.seededCount = await this.store.getDocumentCount().catch(() => 0);
    }
    return result;
  }
}
