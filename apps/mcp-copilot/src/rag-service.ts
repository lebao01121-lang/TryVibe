import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  ALL_POLICY_RAG_RULE_CARD_IDS,
  ATELIER_RAG_KNOWLEDGE_DOCS,
  ATOMIC_RAG_RULE_CARD_IDS,
  DEFAULT_RAG_DATABASE_URL,
  HybridRagRetriever,
  InMemoryKeywordProvider,
  InMemorySemanticProvider,
  OllamaEmbeddingClient,
  PgVectorRagStore,
  RAG_HNSW_INDEX_SPEC,
  SIZE_EXCHANGE_RAG_RULE_CARD_ID,
  SIZE_OUTLIER_RAG_RULE_CARD_ID,
  SPECIALIZED_STYLING_RAG_GUIDE_CARD_IDS,
  computeCopilotFeedbackSummary,
  evaluateBodyMetricOutlier,
  extractBodyMetricsFromText,
  isPgliteMissingRelfilenodeError,
  maskPii,
  quarantineCorruptedPgliteDirectory,
  reciprocalRankFusion,
  resolveDefaultPgliteDataDirRoot,
  toPgVectorLiteral,
  type AiTelemetryRecord,
  type CopilotFeedbackRating,
  type CopilotFeedbackRecord,
  type CopilotFeedbackSummary,
  type CreateRagDocumentInput,
  type FusedRagHit,
  type HybridRagResult,
  type KeywordSearchProvider,
  type KnowledgeCorpusDocument,
  type ListRagDocumentsFilter,
  type RagCitation,
  type RagCorpusSummary,
  type RagDocumentHit,
  type RagReindexOptions,
  type RagReindexResult,
  type RagSearchOptions,
  type RagStoredDocument,
  type RagTestRetrievalOptions,
  type RagTestRetrievalPassage,
  type RagTestRetrievalResult,
  type RagVectorIndexSpec,
  type RouterTier,
  type TelemetryOutcomeStatus,
  type TelemetryPortalScope,
  type UpdateRagDocumentInput,
  type VectorSearchProvider,
} from '@atelier/ai-harness';
import {
  boundedMapSet,
  foldVietnameseAscii as foldVietnameseForRerank,
  RagApprovalStatus,
  RagChannelScope,
  normalizeRagChannelScope,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import {
  type McpCopilotConfig,
  parseSafeConnectionTarget,
  probeTcpConnectivity,
  resolveDefaultRagSnapshotPath,
} from './config.js';
import { isPgliteOrPostgresCorruptionError } from './db-error-sanitizer.js';
import { loadChatbotSchemaSql } from './db/schema-loader.js';

export type RagVectorDbClient = Awaited<ReturnType<PgVectorRagStore['getDbClient']>>;

export interface PersistedSecurityTelemetryRow {
  id: string;
  traceId: string;
  portal: string;
  role: string;
  userId: string | null;
  sessionId: string | null;
  status: string;
  toolName: string | null;
  blockedLayer: string | null;
  matchedRules: string[];
  promptRedacted: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

const INTERNAL_ONLY_RAG_DOC_IDS: ReadonlySet<string> = new Set([
  'rag_doc_10_dual_media_sop',
  'rag_doc_11_supplier_nhap_ai_sop',
  ...ATELIER_RAG_KNOWLEDGE_DOCS.filter(
    (doc) => doc.domain === 'operations_sop' || doc.category === 'operations_sop',
  ).map((doc) => doc.id),
]);

const FORBIDDEN_TRANSACTIONAL_DB_NAMES: ReadonlySet<string> = new Set([
  'order_db',
  'catalog_db',
  'auth_db',
  'inventory_db',
  'payment_db',
  'tryon_db',
  'notify_db',
  'cart_db',
  '.local-minio',
]);

const CHATBOT_TABLES_TO_VERIFY_AND_REINDEX: readonly string[] = [
  'rag_documents',
  'chat_sessions',
  'chat_messages',
  'chat_tool_traces',
  'chat_handover_events',
  'chat_feedback_annotations',
  'ai_telemetry_events',
  'ai_copilot_feedback',
];

const WINDOWS_EBUSY_BACKOFFS_MS: readonly number[] = [200, 600, 1_500];
const STOREFRONT_RAM_CACHE_MAX_ENTRIES = 512;
const STOREFRONT_RAM_CACHE_TTL_MS = 10 * 60_000;

export interface StorefrontRagRetrievalHints {
  intent?: string;
  imageCategory?: string | null;
  hasOrderMismatch?: boolean;
  hasReturnOrOrderContext?: boolean;
  isSizeExchange?: boolean;
  isOutlierBodyMetrics?: boolean;
  asksFabricFit?: boolean;
  asksOccasionStyling?: boolean;
  asksHandoverOrAgent?: boolean;
  trackedProduct?: string | null;
  trackedFabric?: string | null;
  channelScope?: string;
}

export interface ScopedRagRetrieveOptions {
  channelScope?: string;
  domain?: string;
  category?: string;
}

export interface ScopedRagTestRetrievalOptions extends RagTestRetrievalOptions {
  channelScope?: string;
}

export interface ScopedCreateRagDocumentInput extends CreateRagDocumentInput {
  channelScope?: RagChannelScope | string;
  approvalStatus?: RagApprovalStatus;
  sourceSessionId?: string | null;
}

export interface ScopedUpdateRagDocumentInput extends UpdateRagDocumentInput {
  channelScope?: RagChannelScope | string;
  approvalStatus?: RagApprovalStatus;
  sourceSessionId?: string | null;
}

export interface RagDocumentSnapshotEntry {
  id: string;
  title: string;
  content: string;
  category: string;
  domain: string;
  sourceUri: string;
  version: number;
  isActive: boolean;
  updatedBy: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
}

export interface RagDocumentsSnapshotFile {
  version: 1;
  exportedAt: string;
  documentCount: number;
  documents: RagDocumentSnapshotEntry[];
}

export interface RagSelfHealResult {
  healthy: boolean;
  healed: boolean;
  step: 'NONE' | 'STEP1_REINDEX' | 'STEP2_REBUILD_FROM_SNAPSHOT';
  preservedSessions: boolean;
  quarantinedDir: string | null;
  restoredDocuments: number;
  activeDocuments: number;
}

function isVitestOrTestEnv(): boolean {
  return (
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID) ||
    Boolean(process.env.VITEST_POOL_ID) ||
    process.env.NODE_ENV === 'test'
  );
}

function resolveRepoRoot(): string {
  let current = resolve(__dirname);
  for (let depth = 0; depth < 7; depth += 1) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(process.cwd());
}

const RERANK_STOP_WORDS: ReadonlySet<string> = new Set([
  'chao',
  'ban',
  'shop',
  'oi',
  'cho',
  'hoi',
  'minh',
  'toi',
  'em',
  'chi',
  'anh',
  'co',
  'khong',
  'duoc',
  'la',
  'gi',
  'nao',
  'nhu',
  'the',
  'cua',
  'tai',
  'trong',
  'voi',
  'nay',
  'kia',
  'tryvibe',
  'fashion',
  'store',
  'atelier',
  'mau',
  'do',
  'nhan',
  'can',
  'muon',
  'xin',
  'vui',
  'long',
]);

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function withWindowsEbusyRetry<T>(
  operation: () => Promise<T> | T,
  backoffsMs: readonly number[] = WINDOWS_EBUSY_BACKOFFS_MS,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= backoffsMs.length; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      lastErr = err;
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code ?? '')
          : '';
      const msg = err instanceof Error ? err.message : String(err);
      const isRetryableFsLock =
        code === 'EBUSY' ||
        code === 'EPERM' ||
        code === 'ENOTEMPTY' ||
        code === 'EACCES' ||
        /EBUSY|EPERM|resource busy or locked/i.test(msg);
      if (!isRetryableFsLock || attempt >= backoffsMs.length) {
        throw err;
      }
      await sleepMs(backoffsMs[attempt]);
    }
  }
  throw lastErr;
}

export interface PersistedTelemetryTotals {
  totalEvents: number;
  toolCallsByName: Record<string, number>;
  semanticCacheHits: number;
  semanticCacheLookups: number;
  promptInjectionsBlocked: number;
  rbacDenials: number;
  totalPromptTokens: number;
  totalEvalTokens: number;
  averageLatencyMs: number;
  averageTokensPerSec: number;
  lastModelUsed: string;
  lastTokensPerSec: number;
}

export interface SaveCopilotFeedbackInput {
  traceId: string;
  sessionId?: string | null;
  portal: TelemetryPortalScope;
  role: string;
  userId: string;
  rating: CopilotFeedbackRating;
  reason?: string | null;
  promptText?: string | null;
  responseText?: string | null;
}

function sanitizeFeedbackText(raw: string, maxLen: number): string {
  return maskPii(raw.trim())
    .replace(/Bearer\s+[A-Za-z0-9._-]{10,}/gi, '[REDACTED_TOKEN]')
    .replace(/Atelier_[A-Za-z0-9!]+/g, '[REDACTED_SECRET]')
    .slice(0, maxLen);
}

function sanitizeTelemetryMetadata(
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') {
      out[k] = sanitizeFeedbackText(v, 1000);
    } else if (Array.isArray(v)) {
      out[k] = v
        .slice(0, 50)
        .map((item) =>
          typeof item === 'string' ? sanitizeFeedbackText(item, 240) : item,
        );
    } else if (
      typeof v === 'number' ||
      typeof v === 'boolean' ||
      v === null
    ) {
      out[k] = v;
    }
  }
  return out;
}

function parseJsonArrayStrings(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x)).filter(Boolean);
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x)).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObjectRecord(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function toInMemoryCorpus(): KnowledgeCorpusDocument[] {
  return ATELIER_RAG_KNOWLEDGE_DOCS.map((doc) => ({
    sourceId: doc.id,
    title: doc.title,
    snippet: doc.content,
    keywords: Array.isArray(doc.metadata.keywords)
      ? doc.metadata.keywords.map((k) => String(k))
      : [doc.domain],
    tags: [doc.domain],
  }));
}

class MeilisearchSupplementalKeywordProvider implements KeywordSearchProvider {
  constructor(
    private readonly baseProvider: KeywordSearchProvider,
    private readonly meilisearchHost: string,
    private readonly masterKey: string,
  ) {}

  public async search(
    query: string,
    options?: RagSearchOptions,
  ): Promise<RagDocumentHit[]> {
    const topK = options?.topK ?? 5;
    const [baseHits, meiliHits] = await Promise.all([
      this.baseProvider.search(query, options),
      this.searchMeilisearch(query, Math.min(3, topK)),
    ]);

    if (meiliHits.length === 0) {
      return baseHits;
    }

    const seen = new Set(baseHits.map((h) => h.sourceId));
    const merged = [...baseHits];
    for (const hit of meiliHits) {
      if (!seen.has(hit.sourceId)) {
        merged.push(hit);
        seen.add(hit.sourceId);
      }
    }
    return merged.slice(0, topK);
  }

  private async searchMeilisearch(
    query: string,
    limit: number,
  ): Promise<RagDocumentHit[]> {
    if (!this.meilisearchHost) {
      return [];
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 300);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (this.masterKey) {
        headers.Authorization = `Bearer ${this.masterKey}`;
      }

      const response = await fetch(
        `${this.meilisearchHost}/indexes/atelier_products/search`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ q: query, limit }),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        return [];
      }
      const parsed = (await response.json()) as {
        hits?: Array<{
          id?: string;
          slug?: string;
          name?: string;
          fabric?: string;
          description?: string;
        }>;
      };
      if (!Array.isArray(parsed.hits)) {
        return [];
      }

      return parsed.hits
        .filter((h) => Boolean(h.id && h.name))
        .map((h, idx) => ({
          sourceId: `meili_product_${h.slug ?? h.id}`,
          title: `Danh mục sản phẩm: ${h.name}`,
          snippet: `${h.name}${h.fabric ? ` · Chất liệu: ${h.fabric}` : ''}${h.description ? ` — ${h.description.slice(0, 140)}` : ''}`,
          score: Number((0.4 / (idx + 1)).toFixed(4)),
          metadata: { provider: 'meilisearch', productId: h.id, slug: h.slug },
        }));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
}

export class CopilotRagService {
  private readonly fallbackRetriever: HybridRagRetriever;
  private readonly embeddingClient: OllamaEmbeddingClient;
  private pgStore: PgVectorRagStore | null = null;
  private pgRetriever: HybridRagRetriever | null = null;
  /** Single-owner PGlite/Postgres initialization lock (NEVER open duplicate PgVectorRagStore instances). */
  private storeInitPromise: Promise<void> | null = null;
  /** Single-flight self-healing lock so concurrent turns never race during REINDEX / directory recovery. */
  private activeHealingPromise: Promise<RagSelfHealResult> | null = null;
  private backendMode: 'pgvector-postgres' | 'pgvector-pglite' | 'in-memory' = 'in-memory';
  private readonly memoryFeedback: CopilotFeedbackRecord[] = [];
  private readonly storefrontRagLruCache = new Map<
    string,
    { result: HybridRagResult; expiresAtMs: number }
  >();
  private readonly ruleCardCitationCache = new Map<string, RagCitation>();

  constructor(
    private readonly config: McpCopilotConfig,
    private readonly logger: Logger,
    embeddingClient?: OllamaEmbeddingClient,
  ) {
    this.embeddingClient =
      embeddingClient ??
      new OllamaEmbeddingClient({
        baseUrl: config.ollamaOfflineMode ? '' : config.ollamaBaseUrl,
        model: config.ollamaEmbedModel,
        dimension: config.ollamaEmbedDim,
        keepAlive: config.ollamaKeepAlive,
        offlineMode: config.ollamaOfflineMode,
        numGpu: config.ollamaEmbedNumGpu,
      });

    const corpus = toInMemoryCorpus();
    const fallbackKeyword = new MeilisearchSupplementalKeywordProvider(
      new InMemoryKeywordProvider(corpus),
      config.meilisearchHost,
      config.meilisearchMasterKey,
    );
    this.fallbackRetriever = new HybridRagRetriever({
      semanticProvider: new InMemorySemanticProvider(corpus),
      keywordProvider: fallbackKeyword,
      rrfK: 60,
    });
  }

  public getBackendMode(): string {
    return this.backendMode;
  }

  public getEmbedModel(): string {
    return this.embeddingClient.getModel();
  }

  public getEmbedDim(): number {
    return this.embeddingClient.getDimension();
  }

  public getEmbeddingClient(): OllamaEmbeddingClient {
    return this.embeddingClient;
  }

  public isHnswIndexActive(): boolean {
    return this.pgStore?.hnswIndexActive ?? false;
  }

  public getIndexSpec(): RagVectorIndexSpec {
    return this.pgStore?.indexSpec ?? RAG_HNSW_INDEX_SPEC;
  }

  private isRecoverableCorruptionError(err: unknown): boolean {
    return (
      isPgliteMissingRelfilenodeError(err) ||
      isPgliteOrPostgresCorruptionError(err)
    );
  }

  public getSnapshotFilePath(): string {
    if (this.config.ragSnapshotPath && this.config.ragSnapshotPath.trim()) {
      return resolve(this.config.ragSnapshotPath.trim());
    }
    return resolveDefaultRagSnapshotPath(process.env, resolveRepoRoot());
  }

  public getRecoveryDirRoot(): string {
    if (
      this.config.ragRecoveryDirRoot &&
      this.config.ragRecoveryDirRoot.trim()
    ) {
      return resolve(this.config.ragRecoveryDirRoot.trim());
    }
    const repoRoot = resolveRepoRoot();
    if (isVitestOrTestEnv()) {
      const isolatedRoot = resolveDefaultPgliteDataDirRoot({ repoRoot });
      return resolve(isolatedRoot, 'pgdata-auto-recovery');
    }
    return resolve(repoRoot, '.project-data', 'pgdata-auto-recovery');
  }

  private resolveEffectivePgliteDataDirRoot(): string {
    return resolveDefaultPgliteDataDirRoot({
      dataDirRoot: this.config.ragDataDirRoot?.trim() || undefined,
      repoRoot: resolveRepoRoot(),
    });
  }

  private resolveEffectiveRagDbName(tcpReachable: boolean): string {
    return (
      this.config.ragDbName?.trim() ||
      (tcpReachable ? 'rag_vector_db' : 'rag_vector_db_copilot')
    );
  }

  public invalidateRamCache(): void {
    this.storefrontRagLruCache.clear();
    this.ruleCardCitationCache.clear();
  }

  public getRamCacheSize(): number {
    return this.storefrontRagLruCache.size;
  }

  private buildStorefrontCacheKey(
    query: string,
    topK: number,
    hints?: StorefrontRagRetrievalHints,
  ): string {
    const nfcLower = query.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
    const hintKey = hints
      ? [
          hints.intent ?? '',
          hints.imageCategory ?? '',
          hints.hasOrderMismatch ? '1' : '0',
          hints.hasReturnOrOrderContext ? '1' : '0',
          hints.isSizeExchange ? '1' : '0',
          hints.isOutlierBodyMetrics ? '1' : '0',
          hints.asksFabricFit ? '1' : '0',
          hints.asksOccasionStyling ? '1' : '0',
          hints.asksHandoverOrAgent ? '1' : '0',
          foldVietnameseForRerank(hints.trackedProduct ?? ''),
          foldVietnameseForRerank(hints.trackedFabric ?? ''),
          hints.channelScope ? normalizeRagChannelScope(hints.channelScope) : '',
        ].join('|')
      : '';
    return `${topK}::${nfcLower}::${hintKey}`;
  }

  public lookupStorefrontRamCache(
    query: string,
    topK = 3,
    hints?: StorefrontRagRetrievalHints,
  ): HybridRagResult | null {
    const key = this.buildStorefrontCacheKey(query, topK, hints);
    const cached = this.storefrontRagLruCache.get(key);
    if (!cached) {
      return null;
    }
    if (Date.now() > cached.expiresAtMs) {
      this.storefrontRagLruCache.delete(key);
      return null;
    }
    // Promote to MRU
    this.storefrontRagLruCache.delete(key);
    this.storefrontRagLruCache.set(key, cached);
    return cached.result;
  }

  private saveStorefrontRamCache(
    query: string,
    topK: number,
    hints: StorefrontRagRetrievalHints | undefined,
    result: HybridRagResult,
  ): void {
    const key = this.buildStorefrontCacheKey(query, topK, hints);
    if (this.storefrontRagLruCache.has(key)) {
      this.storefrontRagLruCache.delete(key);
    } else if (
      this.storefrontRagLruCache.size >= STOREFRONT_RAM_CACHE_MAX_ENTRIES
    ) {
      const oldestKey = this.storefrontRagLruCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.storefrontRagLruCache.delete(oldestKey);
      }
    }
    this.storefrontRagLruCache.set(key, {
      result,
      expiresAtMs: Date.now() + STOREFRONT_RAM_CACHE_TTL_MS,
    });
  }

  private async applyAuxiliarySchemas(db: RagVectorDbClient): Promise<void> {
    // Authoritative idempotent DDL from src/db/schema.sql + Phase 5A Shadow Learning / RAG scope DDL
    await db.exec(loadChatbotSchemaSql());
    await this.ensureShadowLearningAndRagScopeSchema(db);
  }

  private async ensureShadowLearningAndRagScopeSchema(
    db: RagVectorDbClient,
  ): Promise<void> {
    await db.exec(
      `ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS channel_scope VARCHAR(32) NOT NULL DEFAULT 'ALL_CHANNELS';
       ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS approval_status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE';
       ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS source_session_id VARCHAR(64) NULL;
       CREATE INDEX IF NOT EXISTS idx_rag_documents_scope_approval
         ON rag_documents (approval_status, channel_scope, is_active);

       CREATE TABLE IF NOT EXISTS nlu_blind_spot_queue (
         id UUID PRIMARY KEY,
         session_id VARCHAR(64) NOT NULL,
         channel_source VARCHAR(32) NOT NULL,
         customer_hash VARCHAR(64) NOT NULL,
         raw_utterance_redacted TEXT NOT NULL,
         rrf_score DOUBLE PRECISION NOT NULL DEFAULT 0,
         status VARCHAR(24) NOT NULL DEFAULT 'OPEN',
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );
       CREATE INDEX IF NOT EXISTS idx_nlu_blind_spot_queue_status_created
         ON nlu_blind_spot_queue (status, created_at DESC);
       CREATE INDEX IF NOT EXISTS idx_nlu_blind_spot_queue_session
         ON nlu_blind_spot_queue (session_id);

       CREATE TABLE IF NOT EXISTS nlu_synonym_mappings (
         id UUID PRIMARY KEY,
         slang_phrase VARCHAR(120) UNIQUE NOT NULL,
         canonical_query VARCHAR(240) NOT NULL,
         target_sku_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
         distinct_customer_hashes_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
         distinct_staff_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
         channel_sources_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
         status VARCHAR(24) NOT NULL DEFAULT 'CANDIDATE',
         confidence DOUBLE PRECISION NOT NULL DEFAULT 0.5,
         expires_at TIMESTAMPTZ NOT NULL,
         rolled_back_by VARCHAR(120) NULL,
         rolled_back_reason TEXT NULL,
         rolled_back_at TIMESTAMPTZ NULL,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );
       CREATE INDEX IF NOT EXISTS idx_nlu_synonym_mappings_status_expires
         ON nlu_synonym_mappings (status, expires_at);`,
    );
  }

  private async probeChatbotTables(db: RagVectorDbClient): Promise<void> {
    for (const tableName of CHATBOT_TABLES_TO_VERIFY_AND_REINDEX) {
      await db.query(`SELECT COUNT(*)::int AS cnt FROM ${tableName}`);
    }
    try {
      await db.query(
        `SELECT unread_staff_count, awaiting_staff_reply, session_key_salt, encryption_version,
                crypto_shredded_at, session_blind_hashes, dispatch_mode, auto_assigned_at,
                sla_reassign_count, source_platform, external_thread_id, external_order_sn,
                reply_window_expires_at, frustration_score, frustration_level, fraud_cluster_risk
         FROM chat_sessions LIMIT 1`,
      );
      await db.query(
        `SELECT visibility, whisper_metadata_jsonb, encryption_version, content_enc,
                whisper_metadata_enc, prev_integrity_hash, integrity_hash, search_blind_hashes,
                chart_payload_jsonb, grounding_status
         FROM chat_messages LIMIT 1`,
      );
      await db.query(
        `SELECT original_private_object_key, original_private_bucket, redacted_url, view_level, phash_lsh_bands
         FROM chat_receipt_attachments LIMIT 1`,
      );
      await db.query(
        `SELECT staff_user_id, presence_status, max_concurrent_sessions FROM chat_staff_presence LIMIT 1`,
      );
      await db.query(
        `SELECT id, source_platform, external_sender_hash, identity_blind_hashes FROM channel_customer_identities LIMIT 1`,
      );
      await db.query(
        `SELECT id, dossier_code, session_id, payload_sha256, hmac_signature_hex FROM chat_dispute_dossiers LIMIT 1`,
      );
      await db.query(
        `SELECT id, proposal_code, status FROM admin_ai_proposals LIMIT 1`,
      );
      await db.query(
        `SELECT channel_scope, approval_status, source_session_id FROM rag_documents LIMIT 1`,
      );
      await db.query(
        `SELECT id, session_id, status FROM nlu_blind_spot_queue LIMIT 1`,
      );
      await db.query(
        `SELECT id, slang_phrase, status, expires_at FROM nlu_synonym_mappings LIMIT 1`,
      );
    } catch (colErr) {
      if (this.isRecoverableCorruptionError(colErr)) {
        throw colErr;
      }
      await this.applyAuxiliarySchemas(db);
    }
  }

  private resolveNormalizedChannelScopeFilter(
    rawChannelScope: unknown,
  ): RagChannelScope | undefined {
    if (typeof rawChannelScope !== 'string' || !rawChannelScope.trim()) {
      return undefined;
    }
    const normalized = normalizeRagChannelScope(
      rawChannelScope,
      RagChannelScope.ALL_CHANNELS,
    );
    return normalized === RagChannelScope.ALL_CHANNELS ? undefined : normalized;
  }

  private async searchPgSemanticScoped(
    store: PgVectorRagStore,
    query: string,
    options: RagSearchOptions = {},
  ): Promise<RagDocumentHit[]> {
    const db = await store.getDbClient();
    const topK = Math.max(1, Math.floor(options.topK ?? 5));
    const embedded = await this.embeddingClient.embed(query);
    const queryVec = toPgVectorLiteral(embedded.embedding);

    const conditions: string[] = [
      'is_active = TRUE',
      "COALESCE(approval_status, 'ACTIVE') = 'ACTIVE'",
    ];
    const params: unknown[] = [queryVec];

    const domainFilter =
      typeof options.filters?.domain === 'string'
        ? options.filters.domain.trim()
        : '';
    if (domainFilter && domainFilter !== 'all') {
      params.push(domainFilter);
      conditions.push(`domain = $${params.length}`);
    }

    const categoryFilter =
      typeof options.filters?.category === 'string'
        ? options.filters.category.trim()
        : '';
    if (categoryFilter && categoryFilter !== 'all') {
      params.push(categoryFilter);
      conditions.push(`category = $${params.length}`);
    }

    const channelScopeFilter = this.resolveNormalizedChannelScopeFilter(
      options.filters?.channelScope,
    );
    if (channelScopeFilter) {
      params.push(channelScopeFilter);
      conditions.push(
        `(COALESCE(channel_scope, 'ALL_CHANNELS') = 'ALL_CHANNELS' OR channel_scope = $${params.length})`,
      );
    }

    params.push(topK);
    const limitParam = `$${params.length}`;

    const res = await db.query<{
      id: string;
      parent_doc_id: string | null;
      chunk_index: number | string | null;
      domain: string;
      category: string | null;
      title: string;
      content: string;
      source_uri: string;
      version: number | string | null;
      embedding_model: string | null;
      metadata_jsonb: unknown;
      channel_scope: string | null;
      approval_status: string | null;
      cosine_sim: number | string | null;
      l2_dist: number | string | null;
    }>(
      `SELECT
         id,
         parent_doc_id,
         chunk_index,
         domain,
         category,
         title,
         content,
         source_uri,
         version,
         embedding_model,
         metadata_jsonb,
         COALESCE(channel_scope, 'ALL_CHANNELS') AS channel_scope,
         COALESCE(approval_status, 'ACTIVE') AS approval_status,
         (1 - (embedding <=> $1::vector))::float8 AS cosine_sim,
         (embedding <-> $1::vector)::float8 AS l2_dist
       FROM rag_documents
       WHERE ${conditions.join(' AND ')}
       ORDER BY embedding <=> $1::vector ASC
       LIMIT ${limitParam}`,
      params,
    );

    return res.rows
      .filter((row) => Number(row.cosine_sim ?? 0) > 0.05)
      .map((row) => ({
        sourceId: row.id,
        title: row.title,
        snippet: row.content,
        score: Number(Math.max(0, Number(row.cosine_sim ?? 0)).toFixed(4)),
        metadata: {
          provider: store.hnswIndexActive ? 'pgvector-hnsw' : 'pgvector',
          hnswIndexActive: store.hnswIndexActive,
          embedModel: row.embedding_model || embedded.model,
          embedDim: embedded.dimension,
          embedFallback: embedded.usedFallback,
          dbMode: db.mode,
          domain: row.domain,
          category: row.category || row.domain || 'general',
          sourceUri: row.source_uri,
          version: Number(row.version ?? 1),
          parentDocId: row.parent_doc_id || row.id,
          chunkIndex: Number(row.chunk_index ?? 0),
          channelScope: row.channel_scope || RagChannelScope.ALL_CHANNELS,
          approvalStatus: row.approval_status || RagApprovalStatus.ACTIVE,
          l2Distance: Number(Number(row.l2_dist ?? 0).toFixed(4)),
        },
      }));
  }

  private async searchPgKeywordScoped(
    store: PgVectorRagStore,
    query: string,
    options: RagSearchOptions = {},
  ): Promise<RagDocumentHit[]> {
    const db = await store.getDbClient();
    const topK = Math.max(1, Math.floor(options.topK ?? 5));
    const trimmedQuery = query.trim();
    const foldedQuery = foldVietnameseForRerank(trimmedQuery);
    if (!foldedQuery) {
      return [];
    }

    const queryTokens = foldedQuery.split(' ').filter((t) => t.length >= 2);
    const queryBigrams: string[] = [];
    for (let i = 0; i + 1 < queryTokens.length; i += 1) {
      queryBigrams.push(`${queryTokens[i]} ${queryTokens[i + 1]}`);
    }

    const conditions: string[] = [
      'is_active = TRUE',
      "COALESCE(approval_status, 'ACTIVE') = 'ACTIVE'",
    ];
    const params: unknown[] = [];

    const domainFilter =
      typeof options.filters?.domain === 'string'
        ? options.filters.domain.trim()
        : '';
    if (domainFilter && domainFilter !== 'all') {
      params.push(domainFilter);
      conditions.push(`domain = $${params.length}`);
    }

    const categoryFilter =
      typeof options.filters?.category === 'string'
        ? options.filters.category.trim()
        : '';
    if (categoryFilter && categoryFilter !== 'all') {
      params.push(categoryFilter);
      conditions.push(`category = $${params.length}`);
    }

    const channelScopeFilter = this.resolveNormalizedChannelScopeFilter(
      options.filters?.channelScope,
    );
    if (channelScopeFilter) {
      params.push(channelScopeFilter);
      conditions.push(
        `(COALESCE(channel_scope, 'ALL_CHANNELS') = 'ALL_CHANNELS' OR channel_scope = $${params.length})`,
      );
    }

    if (options.filters?.excludeInternalSop === true) {
      conditions.push(`domain <> 'operations_sop'`);
      conditions.push(`category <> 'operations_sop'`);
    }

    const res = await db.query<{
      id: string;
      parent_doc_id: string | null;
      chunk_index: number | string | null;
      domain: string;
      category: string | null;
      title: string;
      content: string;
      source_uri: string;
      version: number | string | null;
      embedding_model: string | null;
      metadata_jsonb: unknown;
      channel_scope: string | null;
      approval_status: string | null;
    }>(
      `SELECT
         id, parent_doc_id, chunk_index, domain, category, title, content,
         source_uri, version, embedding_model, metadata_jsonb,
         COALESCE(channel_scope, 'ALL_CHANNELS') AS channel_scope,
         COALESCE(approval_status, 'ACTIVE') AS approval_status
       FROM rag_documents
       WHERE ${conditions.join(' AND ')}`,
      params,
    );

    const scored: RagDocumentHit[] = [];
    for (const row of res.rows) {
      const meta = parseJsonObjectRecord(row.metadata_jsonb);
      const keywords = Array.isArray(meta.keywords)
        ? meta.keywords.map((k) => foldVietnameseForRerank(String(k)))
        : [];
      const foldedTitle = foldVietnameseForRerank(row.title);
      const foldedContent = foldVietnameseForRerank(row.content);
      const haystack = `${foldedTitle} ${foldedContent} ${keywords.join(' ')}`;

      let lexicalScore = 0;
      for (const kw of keywords) {
        if (kw && foldedQuery.includes(kw)) {
          lexicalScore += 3.0;
        }
      }
      for (const bg of queryBigrams) {
        if (foldedTitle.includes(bg)) lexicalScore += 2.4;
        else if (foldedContent.includes(bg)) lexicalScore += 1.5;
      }
      for (const tok of queryTokens) {
        if (foldedTitle.includes(tok)) lexicalScore += 1.1;
        else if (haystack.includes(tok)) lexicalScore += 0.5;
      }

      if (lexicalScore > 0.45) {
        scored.push({
          sourceId: row.id,
          title: row.title,
          snippet: row.content,
          score: Number(lexicalScore.toFixed(4)),
          metadata: {
            provider: 'rag-lexical-keyword',
            domain: row.domain,
            category: row.category || row.domain || 'general',
            sourceUri: row.source_uri,
            version: Number(row.version ?? 1),
            parentDocId: row.parent_doc_id || row.id,
            chunkIndex: Number(row.chunk_index ?? 0),
            channelScope: row.channel_scope || RagChannelScope.ALL_CHANNELS,
            approvalStatus: row.approval_status || RagApprovalStatus.ACTIVE,
          },
        });
      }
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, topK);
  }

  private attachActiveStore(store: PgVectorRagStore): void {
    this.pgStore = store;
    const scopedSemanticProvider: VectorSearchProvider = {
      search: (q, opts) => this.searchPgSemanticScoped(store, q, opts),
    };
    const scopedKeywordProvider: KeywordSearchProvider = {
      search: (q, opts) => this.searchPgKeywordScoped(store, q, opts),
    };
    const combinedKeyword = new MeilisearchSupplementalKeywordProvider(
      scopedKeywordProvider,
      this.config.meilisearchHost,
      this.config.meilisearchMasterKey,
    );
    this.pgRetriever = new HybridRagRetriever({
      semanticProvider: scopedSemanticProvider,
      keywordProvider: combinedKeyword,
      rrfK: 60,
    });
    this.backendMode =
      store.getMode() === 'postgres' ? 'pgvector-postgres' : 'pgvector-pglite';
  }

  public async writeDocumentsSnapshot(
    explicitStore?: PgVectorRagStore,
  ): Promise<string | null> {
    const store = explicitStore ?? this.pgStore;
    if (!store) {
      return null;
    }
    try {
      const docs = await store.listDocuments({ includeInactive: true });
      const snapshotPath = this.getSnapshotFilePath();
      if (docs.length === 0 && existsSync(snapshotPath)) {
        return snapshotPath;
      }

      const sanitizedDocs: RagDocumentSnapshotEntry[] = docs.map((d) => ({
        id: d.id,
        title: maskPii(d.title),
        content: maskPii(d.content),
        category: d.category,
        domain: d.domain,
        sourceUri: d.sourceUri,
        version: d.version,
        isActive: d.isActive,
        updatedBy: sanitizeFeedbackText(d.updatedBy || 'system', 120),
        updatedAt: d.updatedAt,
        metadata: sanitizeTelemetryMetadata(d.metadata),
      }));

      const payload: RagDocumentsSnapshotFile = {
        version: 1,
        exportedAt: new Date().toISOString(),
        documentCount: sanitizedDocs.length,
        documents: sanitizedDocs,
      };

      const jsonText = JSON.stringify(payload, null, 2);
      await withWindowsEbusyRetry(() => {
        mkdirSync(dirname(snapshotPath), { recursive: true });
        const tmpFile = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
        writeFileSync(tmpFile, jsonText, 'utf8');
        try {
          renameSync(tmpFile, snapshotPath);
        } catch {
          writeFileSync(snapshotPath, jsonText, 'utf8');
          rmSync(tmpFile, { force: true });
        }
      });

      return snapshotPath;
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to write rag-documents-snapshot.json backup (non-fatal)',
      );
      return null;
    }
  }

  public async restoreDocumentsFromSnapshot(
    explicitStore?: PgVectorRagStore,
  ): Promise<number> {
    const store = explicitStore ?? this.pgStore;
    if (!store) {
      return 0;
    }
    const snapshotPath = this.getSnapshotFilePath();
    if (!existsSync(snapshotPath)) {
      return 0;
    }

    try {
      const rawText = await withWindowsEbusyRetry(() =>
        readFileSync(snapshotPath, 'utf8'),
      );
      const parsed = JSON.parse(rawText) as Partial<RagDocumentsSnapshotFile>;
      if (!Array.isArray(parsed.documents) || parsed.documents.length === 0) {
        return 0;
      }

      const db = await store.getDbClient();
      const existingRes = await db.query<{ doc_key: string }>(
        'SELECT DISTINCT COALESCE(parent_doc_id, id) AS doc_key FROM rag_documents',
      );
      const existingKeys = new Set(existingRes.rows.map((r) => r.doc_key));

      let restored = 0;
      for (const snapDoc of parsed.documents) {
        if (
          !snapDoc ||
          typeof snapDoc.id !== 'string' ||
          !snapDoc.id.trim() ||
          typeof snapDoc.title !== 'string' ||
          !snapDoc.title.trim() ||
          typeof snapDoc.content !== 'string' ||
          !snapDoc.content.trim()
        ) {
          continue;
        }
        const docId = snapDoc.id.trim();
        if (existingKeys.has(docId)) {
          continue;
        }

        await store.createDocument({
          id: docId,
          title: snapDoc.title.trim(),
          content: snapDoc.content.trim(),
          category: snapDoc.category || snapDoc.domain || 'general',
          domain: snapDoc.domain || snapDoc.category || 'general',
          sourceUri: snapDoc.sourceUri,
          metadata:
            snapDoc.metadata && typeof snapDoc.metadata === 'object'
              ? snapDoc.metadata
              : {},
          updatedBy: snapDoc.updatedBy || 'snapshot-restore',
        });

        const targetVersion = Math.max(1, Number(snapDoc.version ?? 1) || 1);
        const targetIsActive = snapDoc.isActive !== false;
        if (targetVersion > 1 || !targetIsActive) {
          await db.query(
            `UPDATE rag_documents
             SET version = $2,
                 is_active = $3,
                 updated_by = $4
             WHERE parent_doc_id = $1 OR id = $1`,
            [
              docId,
              targetVersion,
              targetIsActive,
              snapDoc.updatedBy || 'snapshot-restore',
            ],
          );
        }

        existingKeys.add(docId);
        restored += 1;
      }

      return restored;
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to restore rag-documents-snapshot.json during recovery',
      );
      return 0;
    }
  }

  /**
   * Ensures `rag_documents` is populated in non-ephemeral mode:
   * - Restores `rag-documents-snapshot.json` when `totalAllRows === 0`
   * - Backfills any missing built-in `ATELIER_RAG_KNOWLEDGE_DOCS` & 4 `RULE_*` cards with `{ overwrite: false }`
   * - Writes an up-to-date `rag-documents-snapshot.json`
   */
  public async ensureCorpusSeeded(): Promise<{
    totalAllRows: number;
    restoredFromSnapshot: number;
    seededBuiltIn: number;
  }> {
    const store = await this.ensurePgStoreForAdmin();
    const totalBefore = await store.getDocumentCount(true);
    let restoredFromSnapshot = 0;

    if (totalBefore === 0) {
      restoredFromSnapshot = await this.restoreDocumentsFromSnapshot(store);
    }

    const seededBuiltIn = await store.seedDocuments(
      ATELIER_RAG_KNOWLEDGE_DOCS,
      { overwrite: false },
    );

    const totalAfter = await store.getDocumentCount(true);
    if (
      restoredFromSnapshot > 0 ||
      seededBuiltIn > 0 ||
      (totalAfter > 0 && !existsSync(this.getSnapshotFilePath()))
    ) {
      this.invalidateRamCache();
      await this.writeDocumentsSnapshot(store);
    }

    return {
      totalAllRows: totalAfter,
      restoredFromSnapshot,
      seededBuiltIn,
    };
  }

  /**
   * 2-Step Self-Healing for `rag_vector_db_copilot` wrapped in single-flight `activeHealingPromise`:
   * - Step 1: `SET enable_indexscan = off; SET enable_bitmapscan = off;` + `REINDEX TABLE` on all
   *   chatbot/RAG tables to preserve 100% of chat sessions when only an index file broke.
   * - Step 2 (Fallback when heap file like `base/1/16811` is missing): close broken store, quarantine
   *   `.local-pgdata/rag_vector_db_copilot` into `.project-data/pgdata-auto-recovery/rag_vector_db_copilot-<ts>`,
   *   recreate schema idempotently, and restore `rag-documents-snapshot.json` + seed `ATELIER_RAG_KNOWLEDGE_DOCS`.
   */
  public async verifyAndHealChatbotTables(options?: {
    triggerError?: unknown;
  }): Promise<RagSelfHealResult> {
    if (this.activeHealingPromise) {
      return this.activeHealingPromise;
    }

    this.activeHealingPromise = (async (): Promise<RagSelfHealResult> => {
      this.invalidateRamCache();
      let corruptionDetected = Boolean(
        options?.triggerError &&
          this.isRecoverableCorruptionError(options.triggerError),
      );

      // Ensure initial store attempt ran (unless triggerError already proved corruption)
      if (!this.pgStore && !corruptionDetected) {
        try {
          await this.ensureInitialized(true);
        } catch (openErr) {
          if (this.isRecoverableCorruptionError(openErr)) {
            corruptionDetected = true;
          } else {
            throw openErr;
          }
        }
      }

      if (this.pgStore && !corruptionDetected) {
        try {
          const db = await this.pgStore.getDbClient();
          await this.probeChatbotTables(db);
          // Backfill any newly added built-in RULE_* / GUIDE_* knowledge cards idempotently
          // ONLY when autoSeedRagCorpus is enabled (production / non-ephemeral mode) so
          // isolated unit specs that seed custom docs manually are never pre-populated!
          const shouldAutoSeed =
            this.config.autoSeedRagCorpus ??
            (!isVitestOrTestEnv() && process.env.MCP_EPHEMERAL_TEST !== '1');
          let backfilledBuiltIn = 0;
          if (shouldAutoSeed) {
            const requiredCardIds = [
              ...ALL_POLICY_RAG_RULE_CARD_IDS,
              ...SPECIALIZED_STYLING_RAG_GUIDE_CARD_IDS,
            ];
            const existingRequiredRes = await db.query<{ id: string }>(
              `SELECT DISTINCT COALESCE(parent_doc_id, id) AS id
               FROM rag_documents
               WHERE COALESCE(parent_doc_id, id) = ANY($1::text[])`,
              [requiredCardIds],
            );
            const existingRequiredIds = new Set(existingRequiredRes.rows.map((r) => String(r.id)));
            const missingRequiredCount = requiredCardIds.filter(
              (id) => !existingRequiredIds.has(id),
            ).length;
            if (missingRequiredCount > 0) {
              backfilledBuiltIn = await this.pgStore.seedDocuments(
                ATELIER_RAG_KNOWLEDGE_DOCS,
                { overwrite: false },
              );
              if (backfilledBuiltIn > 0) {
                this.invalidateRamCache();
                await this.writeDocumentsSnapshot(this.pgStore);
              }
            }
          }
          const activeDocuments = await this.pgStore.getDocumentCount(false);
          return {
            healthy: true,
            healed: false,
            step: 'NONE',
            preservedSessions: true,
            quarantinedDir: null,
            restoredDocuments: backfilledBuiltIn,
            activeDocuments,
          };
        } catch (probeErr) {
          if (this.isRecoverableCorruptionError(probeErr)) {
            corruptionDetected = true;
          } else {
            throw probeErr;
          }
        }
      }

      // -----------------------------------------------------------------------
      // STEP 1: Index-only corruption rescue (preserves 100% of chat sessions!)
      // -----------------------------------------------------------------------
      if (this.pgStore) {
        try {
          const db = await this.pgStore.getDbClient();
          await db
            .exec('SET enable_indexscan = off; SET enable_bitmapscan = off;')
            .catch(() => undefined);
          for (const tbl of CHATBOT_TABLES_TO_VERIFY_AND_REINDEX) {
            await db.exec(`REINDEX TABLE ${tbl};`);
          }
          await db
            .exec(
              'REINDEX TABLE chat_receipt_attachments; REINDEX TABLE channel_customer_identities; REINDEX TABLE chat_dispute_dossiers;',
            )
            .catch(() => undefined);
          await db
            .exec('SET enable_indexscan = on; SET enable_bitmapscan = on;')
            .catch(() => undefined);
          await this.pgStore.ensureSchema(db);
          await this.applyAuxiliarySchemas(db);
          await this.probeChatbotTables(db);

          let restoredDocs = 0;
          const totalRows = await this.pgStore.getDocumentCount(true);
          if (totalRows === 0) {
            restoredDocs += await this.restoreDocumentsFromSnapshot(this.pgStore);
          }
          restoredDocs += await this.pgStore.seedDocuments(
            ATELIER_RAG_KNOWLEDGE_DOCS,
            { overwrite: false },
          );
          await this.writeDocumentsSnapshot(this.pgStore);
          const activeDocuments = await this.pgStore.getDocumentCount(false);

          this.logger.warn(
            { step: 'STEP1_REINDEX', activeDocuments },
            'Self-healed rag_vector_db via Step 1 REINDEX (100% chat sessions preserved)',
          );

          return {
            healthy: true,
            healed: true,
            step: 'STEP1_REINDEX',
            preservedSessions: true,
            quarantinedDir: null,
            restoredDocuments: restoredDocs,
            activeDocuments,
          };
        } catch (step1Err) {
          this.logger.warn(
            {
              err:
                step1Err instanceof Error ? step1Err.message : String(step1Err),
            },
            'Step 1 REINDEX could not heal missing heap file; escalating to Step 2 directory quarantine & snapshot restore',
          );
        }
      }

      // -----------------------------------------------------------------------
      // STEP 2: Heap file missing -> Close store under single-flight storeInitPromise,
      //         quarantine via @atelier/db-client quarantineCorruptedPgliteDirectory,
      //         rebuild schema & restore rag-documents-snapshot.json!
      // -----------------------------------------------------------------------
      let releaseStep2Barrier!: () => void;
      const step2InitBarrier = new Promise<void>((resolveBarrier) => {
        releaseStep2Barrier = resolveBarrier;
      });
      this.storeInitPromise = step2InitBarrier;

      try {
        if (this.pgStore) {
          const brokenStore = this.pgStore;
          this.pgStore = null;
          this.pgRetriever = null;
          await brokenStore.close().catch(() => undefined);
        }

        const dataDirRoot = this.resolveEffectivePgliteDataDirRoot();
        const dbName = this.resolveEffectiveRagDbName(false);
        const cleanBaseName = basename(dbName);

        if (
          FORBIDDEN_TRANSACTIONAL_DB_NAMES.has(cleanBaseName) ||
          !cleanBaseName.startsWith('rag_')
        ) {
          throw new Error(
            `SAFETY ABORT: Refusing to quarantine non-RAG directory "${cleanBaseName}".`,
          );
        }

        const corruptedDirPath = resolve(dataDirRoot, cleanBaseName);
        const desiredRecoveryRoot = this.getRecoveryDirRoot();
        let quarantinedDir: string | null =
          await quarantineCorruptedPgliteDirectory(
            corruptedDirPath,
            cleanBaseName,
          );

        if (
          quarantinedDir &&
          resolve(dirname(quarantinedDir)).toLowerCase() !==
            resolve(desiredRecoveryRoot).toLowerCase()
        ) {
          const relocatedPath = resolve(
            desiredRecoveryRoot,
            basename(quarantinedDir),
          );
          const sourceQuarantinePath = quarantinedDir;
          await withWindowsEbusyRetry(() => {
            mkdirSync(desiredRecoveryRoot, { recursive: true });
            try {
              renameSync(sourceQuarantinePath, relocatedPath);
            } catch {
              cpSync(sourceQuarantinePath, relocatedPath, { recursive: true });
              rmSync(sourceQuarantinePath, { recursive: true, force: true });
            }
          });
          quarantinedDir = relocatedPath;
        }

        const rebuiltStore = new PgVectorRagStore({
          databaseUrl:
            this.config.ragVectorDatabaseUrl || DEFAULT_RAG_DATABASE_URL,
          dbName: cleanBaseName,
          dataDirRoot,
          forcePglite: true,
          rrfK: 60,
          embeddingClient: this.embeddingClient,
        });

        const rebuiltDb = await rebuiltStore.ensureInitialized();
        await this.applyAuxiliarySchemas(rebuiltDb);
        await this.probeChatbotTables(rebuiltDb);
        this.attachActiveStore(rebuiltStore);

        const restoredFromSnap =
          await this.restoreDocumentsFromSnapshot(rebuiltStore);
        const seededBuiltIn = await rebuiltStore.seedDocuments(
          ATELIER_RAG_KNOWLEDGE_DOCS,
          { overwrite: false },
        );
        await this.writeDocumentsSnapshot(rebuiltStore);
        const activeDocuments = await rebuiltStore.getDocumentCount(false);

        this.logger.warn(
          {
            step: 'STEP2_REBUILD_FROM_SNAPSHOT',
            quarantinedDir,
            restoredFromSnap,
            seededBuiltIn,
            activeDocuments,
          },
          'Self-healed corrupted PGlite rag_vector_db via Step 2 quarantine + rag-documents-snapshot.json restore',
        );

        return {
          healthy: true,
          healed: true,
          step: 'STEP2_REBUILD_FROM_SNAPSHOT',
          preservedSessions: false,
          quarantinedDir,
          restoredDocuments: restoredFromSnap + seededBuiltIn,
          activeDocuments,
        };
      } finally {
        if (!this.pgStore && this.storeInitPromise === step2InitBarrier) {
          this.storeInitPromise = null;
        }
        releaseStep2Barrier();
      }
    })().finally(() => {
      this.activeHealingPromise = null;
    });

    return this.activeHealingPromise;
  }

  private async ensurePgStoreForAdmin(): Promise<PgVectorRagStore> {
    await this.ensureInitialized(true);
    if (!this.pgStore) {
      throw new Error(
        'CopilotRagService persistent store unavailable after initialization',
      );
    }
    return this.pgStore;
  }

  /**
   * Returns the pure PostgreSQL / PGlite client bound EXCLUSIVELY to `rag_vector_db`.
   * Guarantees `transactionalDbConnections === 0` at all times.
   */
  public async getRagDbClient(): Promise<RagVectorDbClient> {
    const store = await this.ensurePgStoreForAdmin();
    return store.getDbClient();
  }

  public async getCorpusSummary(): Promise<
    RagCorpusSummary & { backendMode: string }
  > {
    const store = await this.ensurePgStoreForAdmin();
    const summary = await store.getCorpusSummary();
    return {
      ...summary,
      backendMode: this.backendMode,
    };
  }

  public async listDocuments(
    filter: ListRagDocumentsFilter = {},
  ): Promise<RagStoredDocument[]> {
    const store = await this.ensurePgStoreForAdmin();
    return store.listDocuments(filter);
  }

  public async getDocument(id: string): Promise<RagStoredDocument | null> {
    const store = await this.ensurePgStoreForAdmin();
    return store.getDocument(id);
  }

  public async createDocument(
    input: ScopedCreateRagDocumentInput,
  ): Promise<RagStoredDocument> {
    const store = await this.ensurePgStoreForAdmin();
    const created = await store.createDocument(input);
    if (
      input.channelScope !== undefined ||
      input.approvalStatus !== undefined ||
      input.sourceSessionId !== undefined
    ) {
      const db = await store.getDbClient();
      const normalizedScope = input.channelScope
        ? normalizeRagChannelScope(input.channelScope, RagChannelScope.ALL_CHANNELS)
        : null;
      const approvalStatus = input.approvalStatus ?? null;
      await db.query(
        `UPDATE rag_documents
         SET channel_scope = COALESCE($2, channel_scope),
             approval_status = COALESCE($3, approval_status),
             source_session_id = COALESCE($4, source_session_id),
             is_active = CASE
               WHEN $3 IN ('DRAFT_PENDING_REVIEW', 'REJECTED') THEN FALSE
               ELSE is_active
             END
         WHERE parent_doc_id = $1 OR id = $1`,
        [created.id, normalizedScope, approvalStatus, input.sourceSessionId ?? null],
      );
    }
    this.invalidateRamCache();
    await this.writeDocumentsSnapshot(store);
    return created;
  }

  public async updateDocument(
    id: string,
    patch: ScopedUpdateRagDocumentInput,
  ): Promise<{ before: RagStoredDocument; after: RagStoredDocument } | null> {
    const store = await this.ensurePgStoreForAdmin();
    const db = await store.getDbClient();
    const prevScopeRes = await db.query<{
      channel_scope: string | null;
      approval_status: string | null;
      source_session_id: string | null;
    }>(
      `SELECT channel_scope, approval_status, source_session_id
       FROM rag_documents
       WHERE parent_doc_id = $1 OR id = $1
       ORDER BY chunk_index ASC
       LIMIT 1`,
      [id.trim()],
    );
    const prevMeta = prevScopeRes.rows[0];

    const updated = await store.updateDocument(id, patch);
    if (updated) {
      const nextScope = patch.channelScope
        ? normalizeRagChannelScope(patch.channelScope, RagChannelScope.ALL_CHANNELS)
        : prevMeta?.channel_scope || RagChannelScope.ALL_CHANNELS;
      const nextApproval =
        patch.approvalStatus ?? prevMeta?.approval_status ?? RagApprovalStatus.ACTIVE;
      const nextSourceSession =
        patch.sourceSessionId !== undefined
          ? patch.sourceSessionId
          : (prevMeta?.source_session_id ?? null);

      await db.query(
        `UPDATE rag_documents
         SET channel_scope = $2,
             approval_status = $3,
             source_session_id = $4
         WHERE parent_doc_id = $1 OR id = $1`,
        [updated.after.id, nextScope, nextApproval, nextSourceSession],
      );

      this.invalidateRamCache();
      await this.writeDocumentsSnapshot(store);
    }
    return updated;
  }

  public async softDeleteDocument(
    id: string,
    updatedBy?: string,
  ): Promise<{
    before: RagStoredDocument;
    after: RagStoredDocument;
    deactivated: true;
  } | null> {
    const store = await this.ensurePgStoreForAdmin();
    const deleted = await store.softDeleteDocument(id, updatedBy);
    if (deleted) {
      this.invalidateRamCache();
      await this.writeDocumentsSnapshot(store);
    }
    return deleted;
  }

  public async reindexDocuments(
    options: RagReindexOptions = {},
  ): Promise<RagReindexResult> {
    const store = await this.ensurePgStoreForAdmin();
    const db = await store.getDbClient();
    const preservedMetaRes = await db.query<{
      doc_key: string;
      channel_scope: string | null;
      approval_status: string | null;
      source_session_id: string | null;
    }>(
      `SELECT DISTINCT ON (COALESCE(parent_doc_id, id))
         COALESCE(parent_doc_id, id) AS doc_key,
         channel_scope,
         approval_status,
         source_session_id
       FROM rag_documents
       ORDER BY COALESCE(parent_doc_id, id), chunk_index ASC`,
    );
    const result = await store.reindexDocuments(options);
    for (const row of preservedMetaRes.rows) {
      if (
        (row.channel_scope && row.channel_scope !== RagChannelScope.ALL_CHANNELS) ||
        (row.approval_status && row.approval_status !== RagApprovalStatus.ACTIVE) ||
        row.source_session_id
      ) {
        await db.query(
          `UPDATE rag_documents
           SET channel_scope = COALESCE($2, channel_scope),
               approval_status = COALESCE($3, approval_status),
               source_session_id = COALESCE($4, source_session_id)
           WHERE parent_doc_id = $1 OR id = $1`,
          [
            row.doc_key,
            row.channel_scope,
            row.approval_status,
            row.source_session_id,
          ],
        );
      }
    }
    this.invalidateRamCache();
    await this.writeDocumentsSnapshot(store);
    return result;
  }

  public async testRetrieval(
    query: string,
    options: ScopedRagTestRetrievalOptions = {},
  ): Promise<RagTestRetrievalResult> {
    const startedAt = performance.now();
    const store = await this.ensurePgStoreForAdmin();
    const normalizedQuery = query.trim();
    const limit = Math.max(1, Math.min(20, Math.floor(options.limit ?? 5)));

    const filters: Record<string, string> = {};
    if (options.domain && options.domain.trim() && options.domain !== 'all') {
      filters.domain = options.domain.trim();
    }
    if (
      options.category &&
      options.category.trim() &&
      options.category !== 'all'
    ) {
      filters.category = options.category.trim();
    }
    const normalizedChannelScope = this.resolveNormalizedChannelScopeFilter(
      options.channelScope,
    );
    if (normalizedChannelScope) {
      filters.channelScope = normalizedChannelScope;
    }

    if (!normalizedQuery) {
      return {
        status: 'NO_GROUNDED_EVIDENCE',
        query: normalizedQuery,
        rrfK: 60,
        latencyMs: Number((performance.now() - startedAt).toFixed(2)),
        hnswIndexActive: store.hnswIndexActive,
        indexSpec: store.indexSpec,
        embeddingModel: this.embeddingClient.getModel(),
        embeddingDim: this.embeddingClient.getDimension(),
        dbMode: store.getMode(),
        passages: [],
        citations: [],
      };
    }

    const candidateTopK = Math.max(limit * 3, 15);
    const searchOpts: RagSearchOptions = {
      topK: candidateTopK,
      ...(Object.keys(filters).length > 0 ? { filters } : {}),
    };

    const [semanticHits, keywordHits] = await Promise.all([
      this.searchPgSemanticScoped(store, normalizedQuery, searchOpts),
      this.searchPgKeywordScoped(store, normalizedQuery, searchOpts),
    ]);

    const fused = reciprocalRankFusion(semanticHits, keywordHits, 60).slice(
      0,
      limit,
    );

    const passages: RagTestRetrievalPassage[] = fused.map((hit) => ({
      id: hit.sourceId,
      sourceId: hit.sourceId,
      parentDocId: String(hit.metadata?.parentDocId ?? hit.sourceId),
      chunkIndex: Number(hit.metadata?.chunkIndex ?? 0),
      title: hit.title,
      content: hit.snippet,
      category: String(
        hit.metadata?.category ?? hit.metadata?.domain ?? 'general',
      ),
      domain: String(hit.metadata?.domain ?? 'general'),
      sourceUri: String(
        hit.metadata?.sourceUri ?? `atelier://kb/${hit.sourceId}`,
      ),
      version: Number(hit.metadata?.version ?? 1),
      rrfScore: hit.score,
      vectorScore: Number(hit.vectorScore ?? 0),
      keywordScore: Number(hit.keywordScore ?? 0),
      vectorRank: hit.semanticRank,
      keywordRank: hit.keywordRank,
    }));

    const citations: RagCitation[] = passages.map((p) => ({
      sourceId: p.sourceId,
      title: p.title,
      snippet: p.content,
      score: p.rrfScore,
    }));

    return {
      status: passages.length > 0 ? 'GROUNDED' : 'NO_GROUNDED_EVIDENCE',
      query: normalizedQuery,
      rrfK: 60,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      hnswIndexActive: store.hnswIndexActive,
      indexSpec: store.indexSpec,
      embeddingModel: this.embeddingClient.getModel(),
      embeddingDim: this.embeddingClient.getDimension(),
      dbMode: store.getMode(),
      passages,
      citations,
    };
  }

  private async ensureInitialized(forcePersistent = false): Promise<void> {
    if (this.pgStore && this.pgRetriever) {
      return;
    }
    if (this.storeInitPromise) {
      await this.storeInitPromise;
      if (this.pgStore || !forcePersistent) {
        return;
      }
    }
    const initTask: Promise<void> = this.initializeStore(forcePersistent).finally(() => {
      if (this.storeInitPromise === initTask && !this.pgStore) {
        this.storeInitPromise = null;
      }
    });
    this.storeInitPromise = initTask;
    await initTask;
  }

  private async initializeStore(forcePersistent = false): Promise<void> {
    const effectiveRagUrl =
      this.config.ragVectorDatabaseUrl || DEFAULT_RAG_DATABASE_URL;
    if (
      !forcePersistent &&
      !this.config.ragVectorDatabaseUrl &&
      !this.config.ragDataDirRoot &&
      this.config.ollamaOfflineMode &&
      process.env.MCP_EPHEMERAL_TEST === '1'
    ) {
      this.backendMode = 'in-memory';
      return;
    }

    const useForcedPglite = Boolean(this.config.ragDataDirRoot);
    const target =
      !useForcedPglite && this.config.ragVectorDatabaseUrl
        ? parseSafeConnectionTarget(this.config.ragVectorDatabaseUrl)
        : null;
    const tcpReachable = target
      ? (await probeTcpConnectivity(target.host, target.port, 250)).reachable
      : false;
    const resolvedDbName = this.resolveEffectiveRagDbName(tcpReachable);
    const resolvedDataDirRoot =
      useForcedPglite || !tcpReachable
        ? this.resolveEffectivePgliteDataDirRoot()
        : this.config.ragDataDirRoot;

    let candidateStore: PgVectorRagStore | null = null;
    try {
      // Connect strictly to rag_vector_db (vector(768) + 5 chatbot tables + telemetry/feedback; ZERO transactional DBs!)
      candidateStore = new PgVectorRagStore({
        databaseUrl: effectiveRagUrl,
        dbName: resolvedDbName,
        dataDirRoot: resolvedDataDirRoot,
        forcePglite: useForcedPglite || !tcpReachable,
        rrfK: 60,
        embeddingClient: this.embeddingClient,
      });

      const db = await candidateStore.ensureInitialized();
      await this.applyAuxiliarySchemas(db);
      await this.probeChatbotTables(db);
      this.attachActiveStore(candidateStore);

      this.logger.info(
        {
          backendMode: this.backendMode,
          dbName: resolvedDbName,
          embedModel: this.embeddingClient.getModel(),
          embedDim: this.embeddingClient.getDimension(),
        },
        'MCP Copilot Layer 3 Hybrid RAG + Stage 9A 5-Table Chatbot Schema & Telemetry initialized on rag_vector_db',
      );
    } catch (error) {
      if (candidateStore && this.pgStore !== candidateStore) {
        await candidateStore.close().catch(() => undefined);
      }
      if (this.isRecoverableCorruptionError(error)) {
        this.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'Detected PGlite/Postgres file corruption during store initialization; running verifyAndHealChatbotTables()',
        );
        try {
          await this.verifyAndHealChatbotTables({ triggerError: error });
          return;
        } catch (healErr) {
          this.logger.error(
            {
              err:
                healErr instanceof Error ? healErr.message : String(healErr),
            },
            'Self-heal failed during store initialization; falling back to in-memory Hybrid RAG',
          );
        }
      }
      this.backendMode = 'in-memory';
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Falling back to in-memory Hybrid RAG corpus for policy citations',
      );
    }
  }

  public async initPersistence(): Promise<boolean> {
    await this.ensureInitialized(true);
    if (this.pgStore) {
      await this.verifyAndHealChatbotTables();
    }
    return Boolean(this.pgStore);
  }

  public async persistTelemetryEvent(entry: AiTelemetryRecord): Promise<void> {
    await this.ensureInitialized();
    if (!this.pgStore) {
      return;
    }
    try {
      const db = await this.pgStore.getDbClient();
      const roleStr =
        entry.roles && entry.roles.length > 0 ? entry.roles.join(',') : 'UNKNOWN';
      const meta = entry.metadata ?? {};
      const userId =
        (typeof entry.userId === 'string' && entry.userId.trim()) ||
        (typeof meta.userId === 'string' && meta.userId.trim()) ||
        null;
      const sessionId =
        typeof meta.sessionId === 'string' && meta.sessionId.trim()
          ? meta.sessionId.trim()
          : null;
      const blockedLayer =
        typeof meta.blockedLayer === 'string' && meta.blockedLayer.trim()
          ? meta.blockedLayer.trim()
          : entry.status === 'BLOCKED_GUARDRAIL'
            ? 'LAYER_6_GUARDRAILS'
            : entry.status === 'BLOCKED_RBAC'
              ? 'LAYER_5_RBAC'
              : null;
      const matchedRules = Array.isArray(meta.matchedRules)
        ? meta.matchedRules.map((r) => String(r)).filter(Boolean)
        : Array.isArray(meta.matchedPatterns)
          ? meta.matchedPatterns.map((r) => String(r)).filter(Boolean)
          : [];
      const promptRedacted =
        typeof meta.promptRedacted === 'string' && meta.promptRedacted.trim()
          ? sanitizeFeedbackText(meta.promptRedacted, 2000)
          : null;
      const sanitizedMeta = sanitizeTelemetryMetadata({
        ...meta,
        ...(userId ? { userId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(blockedLayer ? { blockedLayer } : {}),
        ...(matchedRules.length > 0 ? { matchedRules } : {}),
      });

      await db.query(
        `INSERT INTO ai_telemetry_events (
           id, trace_id, portal, role, model, tier, latency_ms,
           tokens_per_sec, cache_hit, status, tool_name, prompt_eval_count, eval_count,
           user_id, session_id, blocked_layer, matched_rules_jsonb, prompt_redacted, metadata_jsonb,
           created_at
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13,
           $14, $15, $16, $17::jsonb, $18, $19::jsonb,
           $20::timestamptz
         )
         ON CONFLICT (id) DO NOTHING`,
        [
          entry.id,
          entry.traceId || entry.correlationId || entry.id,
          entry.portal || 'ADMIN_PORTAL',
          roleStr,
          entry.modelUsed || 'unknown',
          Number(entry.tier ?? 0),
          Number(entry.latencyMs ?? 0),
          Number(entry.tokensPerSec ?? 0),
          Boolean(entry.cacheHit),
          entry.status || 'SUCCESS',
          entry.toolName || null,
          Number(entry.promptEvalCount ?? 0),
          Number(entry.evalCount ?? 0),
          userId,
          sessionId,
          blockedLayer,
          JSON.stringify(matchedRules),
          promptRedacted,
          JSON.stringify(sanitizedMeta),
          entry.timestamp || new Date().toISOString(),
        ],
      );
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to persist ai_telemetry_events row to rag_vector_db',
      );
    }
  }

  public async listSecurityTelemetryEvents(options?: {
    sessionId?: string;
    limit?: number;
  }): Promise<PersistedSecurityTelemetryRow[]> {
    await this.ensureInitialized();
    if (!this.pgStore) {
      return [];
    }
    const db = await this.pgStore.getDbClient();
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)));
    const conditions = ["status IN ('BLOCKED_GUARDRAIL', 'BLOCKED_RBAC')"];
    const params: unknown[] = [];
    if (options?.sessionId && options.sessionId.trim()) {
      params.push(options.sessionId.trim());
      conditions.push(`session_id = $${params.length}`);
    }
    params.push(limit);

    const res = await db.query<{
      id: string;
      trace_id: string;
      portal: string;
      role: string;
      user_id: string | null;
      session_id: string | null;
      status: string;
      tool_name: string | null;
      blocked_layer: string | null;
      matched_rules_jsonb: unknown;
      prompt_redacted: string | null;
      metadata_jsonb: unknown;
      created_at: string | Date;
    }>(
      `SELECT id, trace_id, portal, role, user_id, session_id, status, tool_name,
              blocked_layer, matched_rules_jsonb, prompt_redacted, metadata_jsonb, created_at
       FROM ai_telemetry_events
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params,
    );

    return res.rows.map((r) => ({
      id: String(r.id),
      traceId: String(r.trace_id),
      portal: String(r.portal || 'ADMIN_PORTAL'),
      role: String(r.role || 'UNKNOWN'),
      userId: r.user_id ? String(r.user_id) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      status: String(r.status),
      toolName: r.tool_name ? String(r.tool_name) : null,
      blockedLayer: r.blocked_layer ? String(r.blocked_layer) : null,
      matchedRules: parseJsonArrayStrings(r.matched_rules_jsonb),
      promptRedacted: r.prompt_redacted ? String(r.prompt_redacted) : null,
      metadata: parseJsonObjectRecord(r.metadata_jsonb),
      createdAt:
        r.created_at instanceof Date
          ? r.created_at.toISOString()
          : String(r.created_at || new Date().toISOString()),
    }));
  }

  public async loadHistoricalTelemetry(limit = 500): Promise<{
    events: AiTelemetryRecord[];
    totals: PersistedTelemetryTotals;
  }> {
    await this.ensureInitialized();
    const emptyTotals: PersistedTelemetryTotals = {
      totalEvents: 0,
      toolCallsByName: {},
      semanticCacheHits: 0,
      semanticCacheLookups: 0,
      promptInjectionsBlocked: 0,
      rbacDenials: 0,
      totalPromptTokens: 0,
      totalEvalTokens: 0,
      averageLatencyMs: 0,
      averageTokensPerSec: 0,
      lastModelUsed: '',
      lastTokensPerSec: 0,
    };

    if (!this.pgStore) {
      return { events: [], totals: emptyTotals };
    }

    try {
      const db = await this.pgStore.getDbClient();
      const [aggRes, toolsRes, rowsRes] = await Promise.all([
        db.query<{
          total_events: number | string;
          cache_hits: number | string;
          cache_lookups: number | string;
          injections_blocked: number | string;
          rbac_denials: number | string;
          total_prompt_tokens: number | string;
          total_eval_tokens: number | string;
          avg_latency_ms: number | string;
          avg_tps: number | string;
        }>(
          `SELECT
             COUNT(*)::int AS total_events,
             COALESCE(SUM(CASE WHEN cache_hit THEN 1 ELSE 0 END), 0)::int AS cache_hits,
             COALESCE(SUM(CASE WHEN cache_hit OR tool_name IN ('hybrid_rag_policy_lookup', 'policy_rag_semantic_cache') THEN 1 ELSE 0 END), 0)::int AS cache_lookups,
             COALESCE(SUM(CASE WHEN status = 'BLOCKED_GUARDRAIL' THEN 1 ELSE 0 END), 0)::int AS injections_blocked,
             COALESCE(SUM(CASE WHEN status = 'BLOCKED_RBAC' THEN 1 ELSE 0 END), 0)::int AS rbac_denials,
             COALESCE(SUM(prompt_eval_count), 0)::int AS total_prompt_tokens,
             COALESCE(SUM(eval_count), 0)::int AS total_eval_tokens,
             COALESCE(AVG(latency_ms), 0)::float8 AS avg_latency_ms,
             COALESCE(AVG(NULLIF(tokens_per_sec, 0)), 0)::float8 AS avg_tps
           FROM ai_telemetry_events`,
        ),
        db.query<{ tool_name: string; cnt: number | string }>(
          `SELECT tool_name, COUNT(*)::int AS cnt
           FROM ai_telemetry_events
           WHERE tool_name IS NOT NULL AND tool_name <> ''
           GROUP BY tool_name`,
        ),
        db.query<{
          id: string;
          trace_id: string;
          portal: string;
          role: string;
          model: string;
          tier: number | string;
          latency_ms: number | string;
          tokens_per_sec: number | string;
          cache_hit: boolean;
          status: string;
          tool_name: string | null;
          prompt_eval_count: number | string;
          eval_count: number | string;
          user_id: string | null;
          session_id: string | null;
          blocked_layer: string | null;
          matched_rules_jsonb: unknown;
          prompt_redacted: string | null;
          metadata_jsonb: unknown;
          created_at: string | Date;
        }>(
          `SELECT id, trace_id, portal, role, model, tier, latency_ms, tokens_per_sec,
                  cache_hit, status, tool_name, prompt_eval_count, eval_count,
                  user_id, session_id, blocked_layer, matched_rules_jsonb, prompt_redacted, metadata_jsonb,
                  created_at
           FROM ai_telemetry_events
           ORDER BY created_at DESC
           LIMIT $1`,
          [Math.max(1, Math.min(1000, Math.floor(limit)))],
        ),
      ]);

      const toolCallsByName: Record<string, number> = {};
      for (const r of toolsRes.rows) {
        if (r.tool_name) {
          toolCallsByName[r.tool_name] = Number(r.cnt ?? 0);
        }
      }

      const agg = aggRes.rows[0];
      const latest = rowsRes.rows[0];

      const events: AiTelemetryRecord[] = rowsRes.rows
        .slice()
        .reverse()
        .map((row) => {
          const tierRaw = Number(row.tier ?? 0);
          const tier: RouterTier = tierRaw === 2 ? 2 : tierRaw === 1 ? 1 : 0;
          const statusRaw = String(row.status || 'SUCCESS').toUpperCase();
          const status: TelemetryOutcomeStatus =
            statusRaw === 'BLOCKED_GUARDRAIL' ||
            statusRaw === 'BLOCKED_RBAC' ||
            statusRaw === 'ERROR'
              ? statusRaw
              : 'SUCCESS';
          const portalRaw = String(row.portal || 'ADMIN_PORTAL').toUpperCase();
          const portal: TelemetryPortalScope =
            portalRaw === 'STOREFRONT' || portalRaw === 'INTERNAL'
              ? portalRaw
              : 'ADMIN_PORTAL';
          const modelUsed = String(row.model || 'unknown');
          const usedFallback = modelUsed.includes('fallback');
          const promptEvalCount = Math.max(0, Number(row.prompt_eval_count ?? 0));
          const evalCount = Math.max(0, Number(row.eval_count ?? 0));
          const latencyMs = Math.max(0, Math.round(Number(row.latency_ms ?? 0)));
          const tokensPerSec = Number(Math.max(0, Number(row.tokens_per_sec ?? 0)).toFixed(2));
          const createdIso =
            row.created_at instanceof Date
              ? row.created_at.toISOString()
              : String(row.created_at || new Date().toISOString());

          const matchedRules = parseJsonArrayStrings(row.matched_rules_jsonb);
          const extraMeta = parseJsonObjectRecord(row.metadata_jsonb);
          const hydratedMeta: Record<string, unknown> = {
            ...extraMeta,
            ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
            ...(row.blocked_layer ? { blockedLayer: String(row.blocked_layer) } : {}),
            ...(matchedRules.length > 0 ? { matchedRules } : {}),
            ...(row.prompt_redacted
              ? { promptRedacted: String(row.prompt_redacted) }
              : {}),
          };

          return {
            id: String(row.id),
            timestamp: createdIso,
            actor_type: 'AI_COPILOT',
            aiProvider: usedFallback ? 'rule_fallback' : 'ollama',
            modelUsed,
            userId: row.user_id ? String(row.user_id) : 'persisted-history',
            roles: String(row.role || 'UNKNOWN')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
            toolName: row.tool_name || 'copilot_chat',
            tier,
            latencyMs,
            promptTokens: promptEvalCount,
            completionTokens: evalCount,
            promptEvalCount,
            evalCount,
            totalDurationMs: latencyMs,
            tokensPerSec,
            costUsd: 0,
            estimatedCostUsd: 0,
            vtonCostUsd: 0,
            cacheHit: Boolean(row.cache_hit),
            correlationId: String(row.trace_id || row.id),
            traceId: String(row.trace_id || row.id),
            portal,
            status,
            usedFallback,
            ...(Object.keys(hydratedMeta).length > 0
              ? { metadata: hydratedMeta }
              : {}),
          };
        });

      return {
        events,
        totals: {
          totalEvents: Number(agg?.total_events ?? 0),
          toolCallsByName,
          semanticCacheHits: Number(agg?.cache_hits ?? 0),
          semanticCacheLookups: Number(agg?.cache_lookups ?? 0),
          promptInjectionsBlocked: Number(agg?.injections_blocked ?? 0),
          rbacDenials: Number(agg?.rbac_denials ?? 0),
          totalPromptTokens: Number(agg?.total_prompt_tokens ?? 0),
          totalEvalTokens: Number(agg?.total_eval_tokens ?? 0),
          averageLatencyMs: Number(Number(agg?.avg_latency_ms ?? 0).toFixed(2)),
          averageTokensPerSec: Number(Number(agg?.avg_tps ?? 0).toFixed(2)),
          lastModelUsed: latest?.model ? String(latest.model) : '',
          lastTokensPerSec: latest?.tokens_per_sec
            ? Number(Number(latest.tokens_per_sec).toFixed(2))
            : 0,
        },
      };
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to hydrate historical ai_telemetry_events from rag_vector_db',
      );
      return { events: [], totals: emptyTotals };
    }
  }

  public async insertFeedback(
    input: SaveCopilotFeedbackInput,
  ): Promise<CopilotFeedbackRecord> {
    await this.ensureInitialized();
    const record: CopilotFeedbackRecord = {
      id: `fb_${randomUUID()}`,
      traceId: input.traceId.trim(),
      sessionId: input.sessionId?.trim() || null,
      portal: input.portal,
      role: input.role || 'UNKNOWN',
      userId: input.userId || 'anonymous',
      rating: input.rating,
      reason: input.reason ? sanitizeFeedbackText(input.reason, 500) : null,
      promptText: input.promptText
        ? sanitizeFeedbackText(input.promptText, 4000)
        : null,
      responseText: input.responseText
        ? sanitizeFeedbackText(input.responseText, 8000)
        : null,
      createdAt: new Date().toISOString(),
    };

    this.memoryFeedback.unshift(record);
    if (this.memoryFeedback.length > 500) {
      this.memoryFeedback.pop();
    }

    if (this.pgStore) {
      try {
        const db = await this.pgStore.getDbClient();
        await db.query(
          `INSERT INTO ai_copilot_feedback (
             id, trace_id, session_id, portal, actor_role, role, user_id,
             rating, reason, prompt_text, response_text, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11::timestamptz)`,
          [
            record.id,
            record.traceId,
            record.sessionId,
            record.portal,
            record.role,
            record.userId,
            record.rating,
            record.reason,
            record.promptText,
            record.responseText,
            record.createdAt,
          ],
        );
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed to persist ai_copilot_feedback row to rag_vector_db',
        );
      }
    }

    return record;
  }

  public async getFeedbackSummary(): Promise<CopilotFeedbackSummary> {
    await this.ensureInitialized();
    if (this.pgStore) {
      try {
        const db = await this.pgStore.getDbClient();
        const [countsRes, reasonsRes] = await Promise.all([
          db.query<{ rating: string; cnt: number | string }>(
            `SELECT rating, COUNT(*)::int AS cnt
             FROM ai_copilot_feedback
             GROUP BY rating`,
          ),
          db.query<{ reason: string }>(
            `SELECT reason
             FROM ai_copilot_feedback
             WHERE reason IS NOT NULL AND BTRIM(reason) <> ''
             ORDER BY created_at DESC
             LIMIT 10`,
          ),
        ]);
        let thumbsUp = 0;
        let thumbsDown = 0;
        for (const row of countsRes.rows) {
          if (String(row.rating).toUpperCase() === 'UP') {
            thumbsUp = Number(row.cnt ?? 0);
          } else if (String(row.rating).toUpperCase() === 'DOWN') {
            thumbsDown = Number(row.cnt ?? 0);
          }
        }
        const recentReasons = reasonsRes.rows
          .map((r) => (r.reason ? sanitizeFeedbackText(String(r.reason), 240) : ''))
          .filter(Boolean);
        return computeCopilotFeedbackSummary(thumbsUp, thumbsDown, recentReasons);
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed to query ai_copilot_feedback summary from rag_vector_db',
        );
      }
    }

    const up = this.memoryFeedback.filter((f) => f.rating === 'UP').length;
    const down = this.memoryFeedback.filter((f) => f.rating === 'DOWN').length;
    const recentReasons = this.memoryFeedback
      .map((f) => f.reason)
      .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      .slice(0, 10);
    return computeCopilotFeedbackSummary(up, down, recentReasons);
  }

  public async listFeedbackForExport(limit = 500): Promise<CopilotFeedbackRecord[]> {
    await this.ensureInitialized();
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    if (this.pgStore) {
      try {
        const db = await this.pgStore.getDbClient();
        const res = await db.query<{
          id: string;
          trace_id: string;
          session_id: string | null;
          portal: string;
          actor_role: string | null;
          role: string | null;
          user_id: string;
          rating: string;
          reason: string | null;
          prompt_text: string | null;
          response_text: string | null;
          created_at: string | Date;
        }>(
          `SELECT id, trace_id, session_id, portal,
                  COALESCE(actor_role, role, 'UNKNOWN') AS actor_role,
                  COALESCE(role, actor_role, 'UNKNOWN') AS role,
                  user_id, rating, reason, prompt_text, response_text, created_at
           FROM ai_copilot_feedback
           ORDER BY created_at DESC
           LIMIT $1`,
          [safeLimit],
        );
        return res.rows.map((r) => ({
          id: String(r.id),
          traceId: String(r.trace_id),
          sessionId: r.session_id ? String(r.session_id) : null,
          portal:
            String(r.portal).toUpperCase() === 'STOREFRONT'
              ? 'STOREFRONT'
              : String(r.portal).toUpperCase() === 'INTERNAL'
                ? 'INTERNAL'
                : 'ADMIN_PORTAL',
          role: String(r.actor_role || r.role || 'UNKNOWN'),
          userId: String(r.user_id || 'anonymous'),
          rating: String(r.rating).toUpperCase() === 'DOWN' ? 'DOWN' : 'UP',
          reason: r.reason ? sanitizeFeedbackText(String(r.reason), 500) : null,
          promptText: r.prompt_text
            ? sanitizeFeedbackText(String(r.prompt_text), 4000)
            : null,
          responseText: r.response_text
            ? sanitizeFeedbackText(String(r.response_text), 8000)
            : null,
          createdAt:
            r.created_at instanceof Date
              ? r.created_at.toISOString()
              : String(r.created_at || new Date().toISOString()),
        }));
      } catch {
        // Fall through to memory feedback
      }
    }
    return this.memoryFeedback.slice(0, safeLimit);
  }

  private resolveGuidedRuleIds(
    query: string,
    hints?: StorefrontRagRetrievalHints,
  ): string[] {
    const folded = foldVietnameseForRerank(query);
    const guided = new Set<string>();
    const imgCat = (hints?.imageCategory ?? '').trim().toUpperCase();

    if (
      imgCat === 'SENSITIVE_ID_CARD' ||
      imgCat === 'INVALID_OR_UNREADABLE' ||
      imgCat === 'PAYMENT_OR_RECEIPT_PROOF' ||
      /\b(?:cccd|cmnd|can\s+cuoc|bien\s+lai|1c26ttr|bl\s+\d|chung\s+tu\s+mua|anh\s+mo)\b/.test(
        folded,
      )
    ) {
      guided.add('RULE_PROOF_VALIDATION');
    }

    if (
      hints?.hasOrderMismatch ||
      /\b(?:chenh\s+lech|chua\s+khop|khong\s+khop|chuyen\s+du|chuyen\s+thieu|sai\s+noi\s+dung\s+chuyen\s+khoan)\b/.test(
        folded,
      )
    ) {
      guided.add('RULE_ORDER_MISMATCH_TROUBLESHOOTING');
    }

    if (
      hints?.hasReturnOrOrderContext ||
      imgCat === 'GARMENT_PHOTO' ||
      (hints !== undefined &&
        /\b(?:qua\s+han\s+doi\s+tra|con\s+han\s+doi\s+tra|flash\s+sale|san\s+pham\s+loi)\b/.test(
          folded,
        ))
    ) {
      guided.add('RULE_RETURN_EXCHANGE_POLICY');
    }

    if (
      hints?.isSizeExchange ||
      /\b(?:doi\s+size|doi\s+co|hoi\s+chat|chat\s+vai|kich\s+nguc|bo\s+bung|cang\s+eo|hoi\s+rong|rong\s+vai|rong\s+eo|boi\s+trong\s+(?:ao|vay|dam|quan)|tuot\s+lung|tang\s+(?:1\s+|2\s+)?size|len\s+(?:1\s+|2\s+)?size|lui\s+(?:1\s+|2\s+)?size|xuong\s+(?:1\s+|2\s+)?size|freesize)\b/.test(
        folded,
      )
    ) {
      guided.add(SIZE_EXCHANGE_RAG_RULE_CARD_ID);
    }

    if (
      hints?.isOutlierBodyMetrics ||
      evaluateBodyMetricOutlier(extractBodyMetricsFromText(query)).isOutlier
    ) {
      guided.add(SIZE_OUTLIER_RAG_RULE_CARD_ID);
    }

    if (
      hints?.asksFabricFit ||
      (/\b(?:linen|lua|satin|organza|tweed|cotton|merino|phom|form|dang\s+suong|relaxed|tailored|co\s+gian)\b/.test(
        folded,
      ) &&
        /\b(?:size|mac|vua|phom|form|dang|co\s+gian|blazer)\b/.test(folded) &&
        !/\b(?:giat\s+may|giat\s+tay|giat\s+kho|giat\s+hap|la\s+hoi|ui\s+hoi|bao\s+quan)\b/.test(
          folded,
        ))
    ) {
      guided.add('GUIDE_FABRIC_FIT_CHARACTERISTICS');
    }

    if (
      hints?.asksOccasionStyling ||
      (/\b(?:phoi\s+do|mix|combo|outfit|di\s+tiec|du\s+tiec|cong\s+so|dao\s+pho|cuoi\s+tuan|dam\s+cuoi|su\s+kien)\b/.test(
        folded,
      ) &&
        !/\b(?:giat|bao\s+quan|chinh\s+sach|doi\s+tra|hoan\s+tien|ord-)\b/.test(folded))
    ) {
      guided.add('GUIDE_OCCASION_STYLING_RULES');
    }

    if (
      hints?.asksHandoverOrAgent ||
      /\b(?:gap\s+nhan\s+vien|chuyen\s+vien\s+cskh|ket\s+noi\s+nhan\s+vien|khi\s+nao\s+chuyen\s+nhan\s+vien|quay\s+lai\s+hoi\s+tryvibe)\b/.test(
        folded,
      )
    ) {
      guided.add('RULE_HUMAN_HANDOVER_SOP');
    }

    return Array.from(guided);
  }

  public async resolveRuleCardCitations(
    ruleIds: readonly string[],
  ): Promise<RagCitation[]> {
    await this.ensureInitialized();
    const uniqueIds = Array.from(
      new Set(ruleIds.map((r) => r.trim()).filter(Boolean)),
    );
    const out: RagCitation[] = [];

    for (const ruleId of uniqueIds) {
      const ramCached = this.ruleCardCitationCache.get(ruleId);
      if (ramCached) {
        out.push(ramCached);
        continue;
      }
      if (this.pgStore) {
        try {
          const doc = await this.pgStore.getDocument(ruleId);
          if (doc && doc.isActive) {
            const cit: RagCitation = {
              sourceId: doc.id,
              title: doc.title,
              snippet: doc.content,
              score: 0.042,
            };
            boundedMapSet(this.ruleCardCitationCache, ruleId, cit, 500);
            out.push(cit);
          }
          continue;
        } catch {
          // Fallback to built-in definition below if DB query transiently fails
        }
      }
      const builtIn = ATELIER_RAG_KNOWLEDGE_DOCS.find((d) => d.id === ruleId);
      if (builtIn) {
        const cit: RagCitation = {
          sourceId: builtIn.id,
          title: builtIn.title,
          snippet: builtIn.content,
          score: 0.042,
        };
        boundedMapSet(this.ruleCardCitationCache, ruleId, cit, 500);
        out.push(cit);
      }
    }

    return out;
  }

  private rerankStorefrontHits(
    query: string,
    hits: readonly FusedRagHit[],
    guidedRuleIds: readonly string[],
    hints?: StorefrontRagRetrievalHints,
  ): FusedRagHit[] {
    const contextTerms = [
      query,
      hints?.trackedProduct ?? '',
      hints?.trackedFabric ?? '',
    ]
      .filter(Boolean)
      .join(' ');
    const foldedQuery = foldVietnameseForRerank(contextTerms);
    const distinctiveTokens = Array.from(
      new Set(
        foldedQuery
          .split(' ')
          .filter((t) => t.length >= 2 && !RERANK_STOP_WORDS.has(t)),
      ),
    );
    const bigrams: string[] = [];
    for (let i = 0; i + 1 < distinctiveTokens.length; i += 1) {
      bigrams.push(`${distinctiveTokens[i]} ${distinctiveTokens[i + 1]}`);
    }

    const hasDiacritics =
      /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(
        contextTerms,
      );
    const accentedQueryTokens = hasDiacritics
      ? Array.from(
          new Set(
            contextTerms
              .normalize('NFC')
              .toLowerCase()
              .replace(/[^\p{L}\p{N}\s]/gu, ' ')
              .split(/\s+/)
              .filter(
                (t) =>
                  t.length >= 2 &&
                  (t === 'bảo' ||
                    t === 'bản' ||
                    !RERANK_STOP_WORDS.has(foldVietnameseForRerank(t))),
              ),
          ),
        )
      : [];

    const guidedSet = new Set(guidedRuleIds);
    const trackedFabricFolded = foldVietnameseForRerank(
      hints?.trackedFabric ?? '',
    );

    const reranked = hits.map((hit) => {
      const parentId =
        typeof hit.metadata?.parentDocId === 'string'
          ? hit.metadata.parentDocId
          : hit.sourceId.replace(/::chunk_\d+$/, '');
      const rawDocText = `${hit.title} ${hit.snippet}`;
      const foldedDoc = foldVietnameseForRerank(rawDocText);
      const docTokenSet = new Set(foldedDoc.split(' ').filter(Boolean));
      const accentedDocSet = hasDiacritics
        ? new Set(
            rawDocText
              .normalize('NFC')
              .toLowerCase()
              .replace(/[^\p{L}\p{N}\s]/gu, ' ')
              .split(/\s+/)
              .filter((t) => t.length >= 2),
          )
        : null;

      let matchedTokens = 0;
      for (const tok of distinctiveTokens) {
        if (docTokenSet.has(tok)) {
          matchedTokens += 1;
        }
      }
      let matchedAccentedTokens = 0;
      if (accentedDocSet && accentedQueryTokens.length > 0) {
        for (const aTok of accentedQueryTokens) {
          if (accentedDocSet.has(aTok)) {
            matchedAccentedTokens += 1;
          }
        }
      }
      let matchedBigrams = 0;
      for (const bg of bigrams) {
        if (foldedDoc.includes(bg)) {
          matchedBigrams += 1;
        }
      }

      const foldedOverlapRatio =
        distinctiveTokens.length > 0
          ? matchedTokens / distinctiveTokens.length
          : 0;
      const accentedOverlapRatio =
        accentedDocSet && accentedQueryTokens.length >= 3
          ? matchedAccentedTokens / accentedQueryTokens.length
          : foldedOverlapRatio;
      const effectiveOverlapRatio = Math.min(
        foldedOverlapRatio,
        accentedOverlapRatio,
      );

      let adjustedScore = hit.score;

      if (guidedSet.has(hit.sourceId) || guidedSet.has(parentId)) {
        adjustedScore += 0.014;
      }
      if (
        trackedFabricFolded &&
        foldedDoc.includes(trackedFabricFolded) &&
        /\b(?:giat|bao\s+quan|la\s+hoi|ui)\b/.test(foldedQuery)
      ) {
        adjustedScore += 0.012;
      }
      if (matchedBigrams > 0 && effectiveOverlapRatio >= 0.34) {
        adjustedScore += Math.min(0.01, matchedBigrams * 0.004);
      }

      // Anti-noise penalty: if query has >= 2 distinctive tokens and < 34% effective token overlap
      // (and no guided RULE_* trigger), penalize weak vector-only/homograph drift below 0.025 threshold
      if (
        !guidedSet.has(parentId) &&
        distinctiveTokens.length >= 2 &&
        effectiveOverlapRatio < 0.34
      ) {
        adjustedScore = Math.min(adjustedScore * 0.45, 0.018);
      }

      return {
        ...hit,
        score: Number(adjustedScore.toFixed(6)),
      };
    });

    return reranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.sourceId.localeCompare(b.sourceId);
    });
  }

  public async retrieveStorefront(
    query: string,
    topK = 3,
    hints?: StorefrontRagRetrievalHints,
  ): Promise<HybridRagResult> {
    const cached = this.lookupStorefrontRamCache(query, topK, hints);
    if (cached) {
      return cached;
    }

    const raw = await this.retrieve(
      query,
      Math.max(topK + 5, 8),
      hints?.channelScope ? { channelScope: hints.channelScope } : undefined,
    );
    const isInternalHit = (hit: {
      sourceId: string;
      metadata?: Record<string, unknown>;
    }): boolean => {
      const parentDocId =
        typeof hit.metadata?.parentDocId === 'string'
          ? hit.metadata.parentDocId
          : hit.sourceId.replace(/::chunk_\d+$/, '');
      const domain =
        typeof hit.metadata?.domain === 'string'
          ? hit.metadata.domain.trim().toLowerCase()
          : '';
      const category =
        typeof hit.metadata?.category === 'string'
          ? hit.metadata.category.trim().toLowerCase()
          : '';
      const tags = Array.isArray(hit.metadata?.tags)
        ? hit.metadata.tags.map((t) => String(t).trim().toLowerCase())
        : [];
      return (
        INTERNAL_ONLY_RAG_DOC_IDS.has(hit.sourceId) ||
        INTERNAL_ONLY_RAG_DOC_IDS.has(parentDocId) ||
        domain === 'operations_sop' ||
        category === 'operations_sop' ||
        tags.includes('operations_sop')
      );
    };

    const candidateHits: FusedRagHit[] = raw.fusedHits.filter(
      (h) => !isInternalHit(h),
    );
    const guidedRuleIds = this.resolveGuidedRuleIds(query, hints);

    if (guidedRuleIds.length > 0) {
      const existingParentIds = new Set(
        candidateHits.map((h) =>
          typeof h.metadata?.parentDocId === 'string'
            ? h.metadata.parentDocId
            : h.sourceId.replace(/::chunk_\d+$/, ''),
        ),
      );
      const missingGuidedIds = guidedRuleIds.filter(
        (id) => !existingParentIds.has(id),
      );
      if (missingGuidedIds.length > 0) {
        const guidedCitations =
          await this.resolveRuleCardCitations(missingGuidedIds);
        for (const gc of guidedCitations) {
          candidateHits.push({
            sourceId: gc.sourceId,
            title: gc.title,
            snippet: gc.snippet,
            score: 0.028,
            semanticRank: null,
            keywordRank: 1,
            vectorScore: 0,
            keywordScore: 3,
            metadata: {
              domain: 'policy',
              category: 'policy_rma',
              parentDocId: gc.sourceId,
              ruleCard: true,
            },
          });
        }
      }
    }

    const rerankedAll = this.rerankStorefrontHits(
      query,
      candidateHits,
      guidedRuleIds,
      hints,
    );

    // Diversify top-K by parentDocId so multi-chunk docs do not crowd out second-topic documents
    const primaryByParent: FusedRagHit[] = [];
    const secondaryChunks: FusedRagHit[] = [];
    const seenParents = new Set<string>();
    for (const hit of rerankedAll) {
      const parentId =
        typeof hit.metadata?.parentDocId === 'string'
          ? hit.metadata.parentDocId
          : hit.sourceId.replace(/::chunk_\d+$/, '');
      if (!seenParents.has(parentId)) {
        seenParents.add(parentId);
        primaryByParent.push(hit);
      } else {
        secondaryChunks.push(hit);
      }
    }
    const filteredHits = [...primaryByParent, ...secondaryChunks].slice(
      0,
      topK,
    );

    const filteredCitations: RagCitation[] = filteredHits.map((h) => ({
      sourceId: h.sourceId,
      title: h.title,
      snippet: h.snippet,
      score: h.score,
    }));

    let finalResult: HybridRagResult;
    if (filteredCitations.length > 0) {
      // Rebuild answer strictly from customer-safe filteredCitations so pre-filter SOP text can NEVER leak
      const safeAnswer = filteredCitations
        .slice(0, 2)
        .map((item) => `[${item.sourceId}] ${item.title}: ${item.snippet}`)
        .join(' | ');
      finalResult = {
        query: raw.query,
        answer: safeAnswer,
        rrfK: raw.rrfK,
        status: 'GROUNDED',
        citations: filteredCitations,
        fusedHits: filteredHits,
      };
    } else {
      finalResult = {
        query: raw.query,
        answer: 'NO_GROUNDED_EVIDENCE',
        rrfK: raw.rrfK,
        status: 'NO_GROUNDED_EVIDENCE',
        citations: [],
        fusedHits: [],
      };
    }

    this.saveStorefrontRamCache(query, topK, hints, finalResult);
    return finalResult;
  }

  public async retrieve(
    query: string,
    topK = 3,
    options?: ScopedRagRetrieveOptions,
  ): Promise<HybridRagResult> {
    await this.ensureInitialized();
    const retriever = this.pgRetriever ?? this.fallbackRetriever;
    const filters: Record<string, string> = {};
    if (options?.domain && options.domain.trim() && options.domain !== 'all') {
      filters.domain = options.domain.trim();
    }
    if (
      options?.category &&
      options.category.trim() &&
      options.category !== 'all'
    ) {
      filters.category = options.category.trim();
    }
    const normalizedChannelScope = this.resolveNormalizedChannelScopeFilter(
      options?.channelScope,
    );
    if (normalizedChannelScope) {
      filters.channelScope = normalizedChannelScope;
    }
    const searchOpts: RagSearchOptions = {
      topK,
      ...(Object.keys(filters).length > 0 ? { filters } : {}),
    };
    try {
      const result = await retriever.retrieve(query, searchOpts);
      if (this.pgStore) {
        // When live rag_vector_db store is active, honor active/deactivated & approval_status/channel_scope state strictly
        return result;
      }
      return result;
    } catch (err) {
      if (this.isRecoverableCorruptionError(err)) {
        try {
          await this.verifyAndHealChatbotTables({ triggerError: err });
          if (this.pgRetriever) {
            return await this.pgRetriever.retrieve(query, searchOpts);
          }
        } catch {
          // Fall through to in-memory fallback retriever
        }
      }
      return this.fallbackRetriever.retrieve(query, searchOpts);
    }
  }

  public async resolveCitations(
    query: string,
    fallbackCitation: RagCitation,
    topK = 3,
    timeoutMs = 3_000,
  ): Promise<RagCitation[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const rag = await Promise.race([
        this.retrieve(query, topK),
        new Promise<null>((resolvePromise) => {
          timer = setTimeout(() => resolvePromise(null), Math.max(500, timeoutMs));
        }),
      ]);
      if (rag && rag.status === 'GROUNDED' && rag.citations.length > 0) {
        return rag.citations;
      }
    } catch {
      // Fallback citation on transient embedding/retrieval timeout
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
    return [fallbackCitation];
  }

  public getAtomicRuleCardIds(): readonly string[] {
    return ATOMIC_RAG_RULE_CARD_IDS;
  }

  public getAllPolicyRuleCardIds(): readonly string[] {
    return ALL_POLICY_RAG_RULE_CARD_IDS;
  }

  public async close(): Promise<void> {
    this.invalidateRamCache();
    this.storeInitPromise = null;
    if (this.pgStore) {
      const s = this.pgStore;
      this.pgStore = null;
      this.pgRetriever = null;
      await s.close().catch(() => undefined);
    }
  }
}
