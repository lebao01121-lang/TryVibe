import { randomUUID } from 'node:crypto';
import { foldVietnamese as foldVietnameseBase } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
  type AtelierDbMode,
} from '@atelier/db-client';
import {
  DEFAULT_OLLAMA_EMBED_DIM,
  OllamaEmbeddingClient,
  embedLocalDeterministic768,
} from '../layer1-models';
import {
  DEFAULT_RRF_K,
  HybridRagRetriever,
  reciprocalRankFusion,
  type HybridRagResult,
  type KeywordSearchProvider,
  type RagCitation,
  type RagDocumentHit,
  type RagSearchOptions,
  type VectorSearchProvider,
} from './hybrid-rag';

export const EMBEDDING_DIM = DEFAULT_OLLAMA_EMBED_DIM;
export const RAG_EMBEDDING_DIM = EMBEDDING_DIM;
export const DEFAULT_RAG_DB_NAME = 'rag_vector_db';
export const DEFAULT_RAG_DATABASE_URL =
  'postgresql://svc_rag:Atelier_Rag2026!@127.0.0.1:5432/rag_vector_db';

export const RAG_CANONICAL_CATEGORIES = [
  'policy_rma',
  'operations_sop',
  'fabric_care',
  'sizing',
  'privacy_tryon',
  'storefront_service',
  'general',
] as const;

export type RagCanonicalCategory = (typeof RAG_CANONICAL_CATEGORIES)[number];

export interface RagVectorIndexSpec {
  readonly type: 'hnsw';
  readonly opClass: 'vector_cosine_ops';
  readonly m: number;
  readonly efConstruction: number;
}

export const RAG_HNSW_INDEX_SPEC: RagVectorIndexSpec = Object.freeze({
  type: 'hnsw',
  opClass: 'vector_cosine_ops',
  m: 16,
  efConstruction: 64,
});

export const RAG_HNSW_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_rag_documents_embedding_hnsw ON rag_documents USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);';

export const RAG_FTS_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_rag_documents_fts_simple ON rag_documents USING gin (to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(content,'')));";

const CANONICAL_RMA_POLICY_TITLE =
  'Chính sách Đổi Hàng 14 Ngày & Bảo Hành 365 Ngày Chuẩn Nam Giới';
const CANONICAL_RMA_POLICY_SOURCE_URI = 'atelier://policies/rma-size-exchange-v2';
const CANONICAL_RMA_POLICY_CONTENT =
  'TryVibe Fashion Store hỗ trợ mọi khách hàng đổi size và đổi hàng trong vòng 14 ngày tính từ ngày giao hàng thành công (delivered_at) không phân biệt hạng thành viên. Điều kiện áp dụng bắt buộc: đơn hàng đã giao thành công (DELIVERED hoặc COMPLETED), sản phẩm thuộc diện được phép đổi trả (is_returnable), còn nguyên tem mác TryVibe, chưa qua giặt ủi, không có mùi lạ và còn số lượng hiệu lực được phép đổi. Quy tắc theo nhóm sản phẩm: (1) Trang phục nguyên giá và ưu đãi dưới 20% được đổi size hoặc đổi mẫu linh hoạt trong 14 ngày; (2) Hàng giảm giá từ 20% trở lên (Mới Mở Bán -20%, Flash Sale, Outlet) chỉ hỗ trợ đổi size trên cùng mã sản phẩm và cùng màu khi còn tồn kho; (3) Sản phẩm vệ sinh cá nhân gồm Tất/vớ, Quần lót Boxer và Nước hoa EDP đã mở niêm phong không áp dụng đổi trả theo nhu cầu cá nhân (chỉ đổi mới 1–1 nếu có lỗi nhà sản xuất). Khi yêu cầu đổi size được duyệt, bưu tá giao size mới đồng thời thu hồi size cũ tại cửa; hoàn tiền xử lý trong 3–5 ngày làm việc sau khi bộ phận kiểm định kho xác nhận đạt chuẩn.';
const CANONICAL_RMA_POLICY_TITLE_SQL = CANONICAL_RMA_POLICY_TITLE.replace(/'/g, "''");
const CANONICAL_RMA_POLICY_CONTENT_SQL = CANONICAL_RMA_POLICY_CONTENT.replace(/'/g, "''");

export const RAG_VERSIONING_ALTER_SQL = `
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'general';
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS version INTEGER DEFAULT 1;
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS updated_by TEXT DEFAULT 'system';
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS parent_doc_id TEXT;
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS chunk_index INTEGER DEFAULT 0;
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS embedding_status TEXT DEFAULT 'EMBEDDED';
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS embedding_model TEXT DEFAULT 'nomic-embed-text';

UPDATE rag_documents
SET
  category = COALESCE(NULLIF(category, ''), NULLIF(domain, ''), 'general'),
  version = COALESCE(version, 1),
  is_active = COALESCE(is_active, TRUE),
  updated_by = COALESCE(NULLIF(updated_by, ''), 'system'),
  updated_at = COALESCE(updated_at, NOW()),
  parent_doc_id = COALESCE(NULLIF(parent_doc_id, ''), id),
  chunk_index = COALESCE(chunk_index, 0),
  embedding_status = COALESCE(NULLIF(embedding_status, ''), 'EMBEDDED'),
  embedding_model = COALESCE(NULLIF(embedding_model, ''), 'nomic-embed-text')
WHERE
  parent_doc_id IS NULL
  OR category IS NULL
  OR version IS NULL
  OR is_active IS NULL
  OR updated_by IS NULL
  OR chunk_index IS NULL
  OR embedding_status IS NULL
  OR embedding_model IS NULL;

CREATE INDEX IF NOT EXISTS idx_rag_documents_active_category
  ON rag_documents (is_active, category, domain);

CREATE INDEX IF NOT EXISTS idx_rag_documents_parent_chunk
  ON rag_documents (parent_doc_id, chunk_index);

UPDATE rag_documents
SET
  title = REPLACE(REPLACE(REPLACE(title, 'TryVibe Atelier', 'TryVibe Fashion Store'), 'TRYVIBE ATELIER', 'TRYVIBE FASHION STORE'), 'Atelier Luxury', 'TryVibe Fashion Store'),
  content = REPLACE(REPLACE(REPLACE(content, 'TryVibe Atelier', 'TryVibe Fashion Store'), 'TRYVIBE ATELIER', 'TRYVIBE FASHION STORE'), 'Atelier Luxury', 'TryVibe Fashion Store')
WHERE
  title ILIKE '%TryVibe Atelier%'
  OR title ILIKE '%Atelier Luxury%'
  OR content ILIKE '%TryVibe Atelier%'
  OR content ILIKE '%Atelier Luxury%';

UPDATE rag_documents
SET
  title = '${CANONICAL_RMA_POLICY_TITLE_SQL}',
  content = '${CANONICAL_RMA_POLICY_CONTENT_SQL}',
  source_uri = '${CANONICAL_RMA_POLICY_SOURCE_URI}',
  metadata_jsonb = jsonb_set(
    COALESCE(metadata_jsonb, '{}'::jsonb),
    '{_fullContent}',
    to_jsonb('${CANONICAL_RMA_POLICY_CONTENT_SQL}'::text),
    true
  ),
  updated_at = NOW()
WHERE
  (id = 'rag_doc_01_rma_size_exchange' OR parent_doc_id = 'rag_doc_01_rma_size_exchange')
  AND (
    content ILIKE '%Silver trở lên%'
    OR source_uri = 'atelier://policies/rma-size-exchange-v1'
    OR (content <> '${CANONICAL_RMA_POLICY_CONTENT_SQL}' AND updated_by = 'system')
  );
`;

export interface RagKnowledgeDocument {
  id: string;
  domain: string;
  category?: string;
  title: string;
  content: string;
  sourceUri: string;
  metadata: Record<string, unknown>;
}

export interface RagChunkOptions {
  maxChunkChars?: number;
  overlapChars?: number;
}

export interface RagDocumentChunk {
  chunkIndex: number;
  chunk_index: number;
  title: string;
  content: string;
  charStart: number;
  charEnd: number;
  totalChunks: number;
}

export interface RagStoredDocumentChunk {
  id: string;
  chunkIndex: number;
  content: string;
  embeddingStatus: string;
  embeddingModel: string;
}

export interface RagStoredDocument {
  id: string;
  parentDocId: string;
  title: string;
  content: string;
  category: string;
  domain: string;
  sourceUri: string;
  version: number;
  isActive: boolean;
  chunkCount: number;
  embeddingStatus: string;
  embeddingModel: string;
  updatedBy: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
  chunks?: RagStoredDocumentChunk[];
}

export interface ListRagDocumentsFilter {
  category?: string;
  domain?: string;
  includeInactive?: boolean;
  q?: string;
}

export interface CreateRagDocumentInput {
  id?: string;
  title: string;
  content: string;
  category?: string;
  domain?: string;
  sourceUri?: string;
  metadata?: Record<string, unknown>;
  updatedBy?: string;
  maxChunkChars?: number;
  overlapChars?: number;
}

export interface UpdateRagDocumentInput {
  title?: string;
  content?: string;
  category?: string;
  domain?: string;
  sourceUri?: string;
  isActive?: boolean;
  metadata?: Record<string, unknown>;
  updatedBy?: string;
  maxChunkChars?: number;
  overlapChars?: number;
}

export interface RagReindexOptions {
  documentIds?: string[];
  updatedBy?: string;
  maxChunkChars?: number;
  overlapChars?: number;
}

export interface RagReindexResult {
  reindexedDocuments: number;
  reindexedChunks: number;
  embeddingModel: string;
  embeddingDim: number;
  usedFallbackEmbedding: boolean;
  durationMs: number;
  hnswIndexActive: boolean;
  indexSpec: RagVectorIndexSpec;
  dbMode: AtelierDbMode;
}

export interface RagTestRetrievalOptions {
  domain?: string;
  category?: string;
  limit?: number;
}

export interface RagTestRetrievalPassage {
  id: string;
  sourceId: string;
  parentDocId: string;
  chunkIndex: number;
  title: string;
  content: string;
  category: string;
  domain: string;
  sourceUri: string;
  version: number;
  rrfScore: number;
  vectorScore: number;
  keywordScore: number;
  vectorRank: number | null;
  keywordRank: number | null;
}

export interface RagTestRetrievalResult {
  status: 'GROUNDED' | 'NO_GROUNDED_EVIDENCE';
  query: string;
  rrfK: number;
  latencyMs: number;
  hnswIndexActive: boolean;
  indexSpec: RagVectorIndexSpec;
  embeddingModel: string;
  embeddingDim: number;
  dbMode: AtelierDbMode;
  passages: RagTestRetrievalPassage[];
  citations: RagCitation[];
}

export interface RagCorpusSummary {
  activeDocuments: number;
  totalDocuments: number;
  activeChunks: number;
  totalChunks: number;
  embeddingModel: string;
  embeddingDim: number;
  hnswIndexActive: boolean;
  ftsIndexActive: boolean;
  indexSpec: RagVectorIndexSpec;
  dbMode: AtelierDbMode;
}

export interface PgVectorRagStoreOptions {
  databaseUrl?: string;
  dbName?: string;
  dataDirRoot?: string;
  connectTimeoutMs?: number;
  forcePglite?: boolean;
  rrfK?: number;
  embeddingClient?: OllamaEmbeddingClient;
  /**
   * Optional pre-initialized DB client (primarily for deterministic unit tests mocking `mode: 'postgres'`).
   */
  dbClient?: AtelierDbClient;
  /**
   * Optional initial FTS GIN index status when injecting `dbClient` directly.
   */
  ftsIndexActive?: boolean;
  /**
   * Whether to auto-seed built-in knowledge fixture documents during `initializeInternal()`.
   * Defaults to `false` so production/clean-slate `rag_vector_db` starts with 0 demo documents.
   */
  autoSeed?: boolean;
}

export interface PostgresFtsKeywordQueryOptions {
  topK?: number;
  domainFilter?: string;
  categoryFilter?: string;
  excludeInternalSop?: boolean;
}

export interface PostgresFtsKeywordQuerySpec {
  sql: string;
  params: unknown[];
  candidateLimit: number;
}

export interface HybridRagQueryOutput {
  status: 'GROUNDED' | 'NO_GROUNDED_EVIDENCE';
  query: string;
  answer: string;
  passages: Array<{
    sourceId: string;
    title: string;
    content: string;
    domain: string;
    category: string;
    sourceUri: string;
    score: number;
  }>;
  citations: RagCitation[];
  rrfK: number;
  dbMode: AtelierDbMode;
}

interface RagDocumentRow {
  id: string;
  parent_doc_id?: string | null;
  chunk_index?: number | string | null;
  domain: string;
  category?: string | null;
  title: string;
  content: string;
  source_uri: string;
  version?: number | string | null;
  is_active?: boolean | null;
  embedding_status?: string | null;
  embedding_model?: string | null;
  updated_by?: string | null;
  updated_at?: string | Date | null;
  metadata_jsonb: Record<string, unknown> | string | null;
  cosine_sim?: number;
  l2_dist?: number;
  fts_rank?: number | string | null;
}

/**
 * Builds a parameterized PostgreSQL 16 Full-Text Search (`ts_rank_cd` + `plainto_tsquery('simple', $1)`)
 * query aligned with the existing GIN index `idx_rag_documents_fts_simple` on
 * `to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(content, ''))`.
 */
export function buildPostgresFtsKeywordQuery(
  query: string,
  options: PostgresFtsKeywordQueryOptions = {},
): PostgresFtsKeywordQuerySpec {
  const topK = Math.max(1, Math.floor(options.topK ?? 5));
  const candidateLimit = Math.max(topK * 4, 24);
  const params: unknown[] = [query.trim()];
  const conditions: string[] = ['is_active = TRUE'];

  const domainFilter = options.domainFilter?.trim() ?? '';
  if (domainFilter && domainFilter !== 'all') {
    params.push(domainFilter);
    conditions.push(`domain = $${params.length}`);
  }

  const categoryFilter = options.categoryFilter?.trim() ?? '';
  if (categoryFilter && categoryFilter !== 'all') {
    params.push(categoryFilter);
    conditions.push(`category = $${params.length}`);
  }

  if (options.excludeInternalSop) {
    conditions.push(`domain <> 'operations_sop'`);
    conditions.push(`category <> 'operations_sop'`);
  }

  const tsvectorExpr =
    "to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(content, ''))";
  conditions.push(`${tsvectorExpr} @@ plainto_tsquery('simple', $1)`);

  params.push(candidateLimit);
  const limitParam = `$${params.length}`;

  const sql = `SELECT
         id, parent_doc_id, chunk_index, domain, category, title, content,
         source_uri, version, embedding_model, metadata_jsonb,
         ts_rank_cd(${tsvectorExpr}, plainto_tsquery('simple', $1)) AS fts_rank
       FROM rag_documents
       WHERE ${conditions.join(' AND ')}
       ORDER BY fts_rank DESC
       LIMIT ${limitParam}`;

  return { sql, params, candidateLimit };
}

function foldVietnamese(input: string): string {
  return foldVietnameseBase(input)
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugifyDocId(input: string): string {
  const folded = foldVietnamese(input)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return folded || 'document';
}

function parseMetadataJson(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return { ...raw };
}

function stripInternalMetadata(meta: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (k === '_fullContent') {
      continue;
    }
    cleaned[k] = v;
  }
  return cleaned;
}

function toIsoTimestamp(value: string | Date | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return new Date().toISOString();
}

function splitLongSegmentByWords(segment: string, maxLen: number): string[] {
  const words = segment.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      if (word.length <= maxLen) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxLen) {
          out.push(word.slice(i, i + maxLen));
        }
      }
      continue;
    }

    if (current.length + 1 + word.length <= maxLen) {
      current = `${current} ${word}`;
    } else {
      out.push(current);
      if (word.length <= maxLen) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxLen) {
          out.push(word.slice(i, i + maxLen));
        }
        current = '';
      }
    }
  }

  if (current) {
    out.push(current);
  }
  return out;
}

function extractOverlapTail(text: string, overlapChars: number): string {
  if (overlapChars <= 0 || !text) {
    return '';
  }
  const trimmed = text.trim();
  if (trimmed.length <= overlapChars) {
    return trimmed;
  }

  const rawTail = trimmed.slice(trimmed.length - overlapChars);
  // Avoid cutting a Vietnamese word in half by advancing to the first space if reasonable
  const firstSpace = rawTail.indexOf(' ');
  if (firstSpace > 0 && firstSpace < Math.floor(overlapChars * 0.6)) {
    return rawTail.slice(firstSpace + 1).trim();
  }
  return rawTail.trim();
}

/**
 * Context-overlapping Vietnamese-aware chunker for RAG documents.
 * - Short documents (`content.length <= maxChunkChars`) stay as single chunk `0`.
 * - Preserves Vietnamese sentences & paragraphs cleanly without splitting mid-word.
 * - Prepends `[<title>] ` context prefix and overlapping trailing context on continuation chunks (`chunk_index = 1..N-1`).
 */
export function chunkRagDocument(
  title: string,
  content: string,
  options: RagChunkOptions = {},
): RagDocumentChunk[] {
  const cleanTitle = title.trim();
  const normalizedContent = content.replace(/\r\n/g, '\n').trim();
  const maxChunkChars = Math.max(120, Math.floor(options.maxChunkChars ?? 700));
  const overlapChars = Math.max(
    0,
    Math.min(
      Math.floor(options.overlapChars ?? 120),
      Math.floor(maxChunkChars * 0.45),
    ),
  );

  if (!normalizedContent) {
    return [
      {
        chunkIndex: 0,
        chunk_index: 0,
        title: cleanTitle,
        content: cleanTitle,
        charStart: 0,
        charEnd: cleanTitle.length,
        totalChunks: 1,
      },
    ];
  }

  if (normalizedContent.length <= maxChunkChars) {
    return [
      {
        chunkIndex: 0,
        chunk_index: 0,
        title: cleanTitle,
        content: normalizedContent,
        charStart: 0,
        charEnd: normalizedContent.length,
        totalChunks: 1,
      },
    ];
  }

  const titlePrefix = cleanTitle ? `[${cleanTitle}] ` : '';
  const firstBodyBudget = maxChunkChars;
  const continuationBodyBudget = Math.max(
    100,
    maxChunkChars - titlePrefix.length,
  );

  // Split into paragraph/sentence units preserving Vietnamese punctuation
  const paragraphs = normalizedContent
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const units: string[] = [];
  for (const para of paragraphs) {
    const sentences = para
      .split(/(?<=[.!?…;])\s+|\n+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const sentence of sentences) {
      if (sentence.length <= continuationBodyBudget) {
        units.push(sentence);
      } else {
        units.push(...splitLongSegmentByWords(sentence, continuationBodyBudget));
      }
    }
  }

  const rawBodies: string[] = [];
  let unitIdx = 0;

  while (unitIdx < units.length) {
    const isFirst = rawBodies.length === 0;
    const budget = isFirst ? firstBodyBudget : continuationBodyBudget;
    const prevBody = isFirst ? '' : rawBodies[rawBodies.length - 1];
    const rawOverlap = isFirst ? '' : extractOverlapTail(prevBody, overlapChars);

    // Ensure overlap leaves plenty of room for new sentence units
    const maxOverlapForThisChunk = Math.max(
      0,
      Math.min(rawOverlap.length, Math.floor(budget * 0.4)),
    );
    const overlapPrefix =
      rawOverlap.length > maxOverlapForThisChunk
        ? extractOverlapTail(rawOverlap, maxOverlapForThisChunk)
        : rawOverlap;

    let body = overlapPrefix;
    let addedNewUnits = 0;

    while (unitIdx < units.length) {
      const nextUnit = units[unitIdx];
      const separator = body ? ' ' : '';
      const candidate = `${body}${separator}${nextUnit}`;
      if (candidate.length <= budget) {
        body = candidate;
        unitIdx += 1;
        addedNewUnits += 1;
      } else if (addedNewUnits === 0) {
        // Guarantee forward progress even if overlap + unit slightly exceeds budget
        const allowedForUnit = Math.max(
          40,
          budget - (overlapPrefix ? overlapPrefix.length + 1 : 0),
        );
        if (nextUnit.length <= budget) {
          body = nextUnit;
          unitIdx += 1;
          addedNewUnits += 1;
        } else {
          const splitPieces = splitLongSegmentByWords(nextUnit, allowedForUnit);
          body = overlapPrefix
            ? `${overlapPrefix} ${splitPieces[0]}`
            : splitPieces[0];
          const remainder = splitPieces.slice(1).join(' ');
          if (remainder) {
            units[unitIdx] = remainder;
          } else {
            unitIdx += 1;
          }
          addedNewUnits += 1;
        }
        break;
      } else {
        break;
      }
    }

    if (body.trim()) {
      rawBodies.push(body.trim());
    }
  }

  let runningOffset = 0;
  const totalChunks = rawBodies.length;

  return rawBodies.map((body, idx) => {
    const finalContent = idx === 0 ? body : `${titlePrefix}${body}`;
    const charStart = runningOffset;
    const charEnd = charStart + body.length;
    runningOffset = Math.max(0, charEnd - overlapChars);
    return {
      chunkIndex: idx,
      chunk_index: idx,
      title: cleanTitle,
      content: finalContent,
      charStart,
      charEnd,
      totalChunks,
    };
  });
}

export function computeDeterministicEmbedding64(text: string): number[] {
  return embedLocalDeterministic768(text, 64);
}

export function computeDeterministicEmbedding768(text: string): number[] {
  return embedLocalDeterministic768(text, EMBEDDING_DIM);
}

export function toPgVectorLiteral(embedding: readonly number[]): string {
  return `[${embedding.join(',')}]`;
}

export const ATOMIC_RAG_RULE_CARD_IDS = [
  'RULE_PROOF_VALIDATION',
  'RULE_RETURN_EXCHANGE_POLICY',
  'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
  'RULE_HUMAN_HANDOVER_SOP',
] as const;

export type AtomicRagRuleCardId = (typeof ATOMIC_RAG_RULE_CARD_IDS)[number];

export const SIZE_EXCHANGE_RAG_RULE_CARD_ID = 'RULE_SIZE_EXCHANGE_POLICY' as const;
export type SizeExchangeRagRuleCardId = typeof SIZE_EXCHANGE_RAG_RULE_CARD_ID;

export const SIZE_OUTLIER_RAG_RULE_CARD_ID = 'RULE_SIZE_OUTLIER_TALL_SLIM_CURVY' as const;
export type SizeOutlierRagRuleCardId = typeof SIZE_OUTLIER_RAG_RULE_CARD_ID;

export const SPECIALIZED_STYLING_RAG_GUIDE_CARD_IDS = [
  'GUIDE_FABRIC_FIT_CHARACTERISTICS',
  'GUIDE_OCCASION_STYLING_RULES',
] as const;
export type SpecializedStylingRagGuideCardId =
  (typeof SPECIALIZED_STYLING_RAG_GUIDE_CARD_IDS)[number];

export const ALL_POLICY_RAG_RULE_CARD_IDS = [
  ...ATOMIC_RAG_RULE_CARD_IDS,
  SIZE_EXCHANGE_RAG_RULE_CARD_ID,
  SIZE_OUTLIER_RAG_RULE_CARD_ID,
] as const;
export type PolicyRagRuleCardId = (typeof ALL_POLICY_RAG_RULE_CARD_IDS)[number];

export const ATELIER_RAG_KNOWLEDGE_DOCS: readonly RagKnowledgeDocument[] = [
  {
    id: 'rag_doc_01_rma_size_exchange',
    domain: 'policy_rma',
    category: 'policy_rma',
    title: CANONICAL_RMA_POLICY_TITLE,
    content: CANONICAL_RMA_POLICY_CONTENT,
    sourceUri: CANONICAL_RMA_POLICY_SOURCE_URI,
    metadata: {
      keywords: [
        'doi size',
        'doi tra',
        'rma',
        '14 ngay',
        'member',
        'silver',
        'gold',
        'platinum',
        'diamond',
        'delivered',
        'completed',
        'is_returnable',
        'hoan tra',
        'hoan tien',
        '2 chieu',
        'mien phi',
        'boxer',
        'tat',
        'nuoc hoa',
      ],
      version: 'v3.0.0',
    },
  },
  {
    id: 'rag_doc_02_tryon_privacy_15min',
    domain: 'privacy_tryon',
    category: 'privacy_tryon',
    title: 'Cam kết quyền riêng tư Phòng Thử Đồ AI — Tự động xóa cứng sau 15 phút',
    content:
      'Mọi ảnh cá nhân và ảnh kết quả từ Phòng Thử Đồ AI (Camera căn dáng & Tải ảnh tĩnh) được lưu trữ độc lập trong kho kín atelier-private-tryon (chặn hoàn toàn truy cập công khai HTTP 403, chỉ truy xuất qua Presigned URL ngắn hạn). Hệ thống áp dụng cơ chế vòng đời dữ liệu tự động xóa cứng vĩnh viễn sau đúng 15 phút kể từ khi hoàn tất phiên thử đồ (tryon.media.purged), không lưu bản sao và tuyệt đối không sử dụng ảnh khách hàng để huấn luyện mô hình AI.',
    sourceUri: 'atelier://policies/tryon-privacy-15m-v1',
    metadata: {
      keywords: [
        '15 phut',
        'xoa cung',
        'vinh vien',
        'rieng tu',
        'thu do ai',
        'private-tryon',
        'anh thu do',
      ],
      version: 'v1.0.0',
    },
  },
  {
    id: 'rag_doc_03_size_chart_tops_blazers',
    domain: 'sizing',
    category: 'sizing',
    title: 'Quy chuẩn bảng size Áo Thun, Polo, Sơ Mi & Áo Khoác Nam (S–XXL · Dáng F1–F5)',
    content:
      'Bảng size Áo Nam chuẩn vóc dáng đàn ông Việt Nam tại TryVibe Fashion Store: S (162–168cm, 54–61kg, ngực 90cm, eo 76cm, vai 42cm), M (167–173cm, 61–69kg, ngực 95cm, eo 80cm, vai 43.5cm), L (172–178cm, 69–77kg, ngực 100cm, eo 85cm, vai 45cm), XL (176–183cm, 77–86kg, ngực 105cm, eo 90cm, vai 46.5cm), XXL (180–188cm, 86–98kg, ngực 111cm, eo 96cm, vai 48cm). Hệ 5 phom dáng nam: F1 (Ôm sát thể thao), F2 (Vừa vặn tôn dáng), F3 (Chuẩn mực dễ mặc), F4 (Rộng thoải mái), F5 (Boxy/Baggy cá tính).',
    sourceUri: 'atelier://sizing/tops-blazers-v2',
    metadata: {
      keywords: [
        'bang size',
        'ao thun',
        'ao polo',
        'ao blazer',
        'ao so mi',
        'ao khoac',
        'nguc',
        'eo',
        'vai',
        'f1',
        'f2',
        'f3',
        'f4',
        'f5',
        's',
        'm',
        'l',
        'xl',
        'xxl',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_04_size_chart_bottoms_skirts',
    domain: 'sizing',
    category: 'sizing',
    title: 'Quy chuẩn bảng size Quần Jeans, Quần Tây, Quần Dài & Quần Short Nam (Size 28–36 & S–XXL)',
    content:
      'Bảng size Quần Nam đo tại vòng lưng quần trên xương hông 2cm và vòng hông đầy nhất: Size 28 (eo 72cm, hông 89cm), Size 29 (eo 75cm, hông 92cm), Size 30 (eo 78cm, hông 95cm), Size 31 (eo 81cm, hông 98cm), Size 32 (eo 84cm, hông 101cm), Size 33 (eo 87cm, hông 104cm), Size 34 (eo 90cm, hông 107cm), Size 36 (eo 95cm, hông 112cm). Với Quần Short cạp chun hoặc Jogger dùng thang S–XXL. Nếu số đo vòng eo và vòng hông rơi vào hai cỡ liền kề, ưu tiên chọn theo vòng hông với quần tây xếp ly và chọn theo vòng lưng với quần jeans co giãn nhẹ.',
    sourceUri: 'atelier://sizing/mens-bottoms-v2',
    metadata: {
      keywords: [
        'quan tay',
        'quan jeans',
        'quan dai',
        'quan short',
        'vong eo',
        'vong hong',
        '28',
        '29',
        '30',
        '31',
        '32',
        '33',
        '34',
        '36',
        'bang size quan',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_05_size_chart_dresses',
    domain: 'sizing',
    category: 'sizing',
    title: 'Quy chuẩn bảng size Giày Nam (EU 39–45), Dép Đôi (40-41..44-45) & Nước Hoa EDP (8ML/50ML)',
    content:
      'Bảng quy đổi chiều dài bàn chân sang size Giày Nam và Dép Nam tại TryVibe Fashion Store (chừa khoảng thở mũi chân 1.5–2cm cho phom mũi thuôn): chân 24.5cm chọn EU 39, 25.2cm chọn EU 40 (Dép 40-41), 25.8cm chọn EU 41 (Dép 40-41), 26.5cm chọn EU 42 (Dép 42-43), 27.2cm chọn EU 43 (Dép 42-43), 27.8cm chọn EU 44 (Dép 44-45), 28.4cm chọn EU 45 (Dép 44-45). Bàn chân bè ngang không co giãn nên tăng 1 size giày. Nước hoa Nam EDP No.01–No.10 có 2 dung tích: bản bỏ túi 8ML và bản tiêu chuẩn 50ML lưu hương 8–12 giờ.',
    sourceUri: 'atelier://sizing/footwear-perfume-v2',
    metadata: {
      keywords: [
        'bang size giay',
        'size giay',
        'size dep',
        'chieu dai chan',
        '39',
        '40',
        '41',
        '42',
        '43',
        '44',
        '45',
        '40-41',
        '42-43',
        '44-45',
        'nuoc hoa',
        'edp',
        '8ml',
        '50ml',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_06_stretch_calibration',
    domain: 'sizing',
    category: 'sizing',
    title: 'Hiệu chỉnh tư vấn size theo độ co giãn vải (NONE / LIGHT / HIGH)',
    content:
      'Hệ thống tư vấn size trung thực hiệu chỉnh theo độ co giãn thực tế của chất liệu: vải NONE (Lụa tơ tằm 19 momme, Linen hữu cơ, Organza, Tweed) không co giãn nên khuyến nghị tăng 1 size khi số đo nằm gần ngưỡng trên; vải LIGHT (Gabardine, Wool pha Spandex) giữ đúng cỡ chuẩn; vải HIGH (Len Merino, Dệt kim Bông Ai Cập) đàn hồi tốt, phù hợp chọn đúng size hoặc ưu tiên SLIM nếu thích ôm dáng.',
    sourceUri: 'atelier://sizing/stretch-calibration-v1',
    metadata: {
      keywords: [
        'co gian',
        'none',
        'light',
        'high',
        'hieu chinh',
        'tu van size',
        'fit preference',
      ],
      version: 'v1.0.0',
    },
  },
  {
    id: 'rag_doc_07_care_silk_organza',
    domain: 'fabric_care',
    category: 'fabric_care',
    title: 'Hướng dẫn bảo quản Áo Thun Coolmax, Polo Pique, Sơ Mi Oxford & Sơ Mi Lụa Nam',
    content:
      'Áo thun Coolmax thoáng khí, Áo Polo Pique Bông Ai Cập và Áo sơ mi Oxford nam nên lộn mặt trái và giặt nước mát dưới 30°C với dung dịch giặt có độ pH trung tính (không dùng chất tẩy clo mạnh làm xơ sợi hoặc bạc màu). Với dòng Áo sơ mi lụa nam mỏng nhẹ, ưu tiên giặt tay nhẹ nhàng bằng nước mát dưới 30°C và dung dịch pH trung tính. Không vắt xoắn mạnh ở cổ áo; giũ phẳng rồi phơi trong bóng râm thoáng gió, tránh nắng gắt trực tiếp. Là hơi nước ở nhiệt độ thấp trên mặt trái vải.',
    sourceUri: 'atelier://care/mens-tops-coolmax-oxford-v2',
    metadata: {
      keywords: [
        'bao quan',
        'coolmax',
        'polo pique',
        'ao so mi oxford',
        'ao so mi lua',
        'so mi lua',
        'lua',
        'cotton',
        'giat tay',
        'giat may',
        '30°c',
        'la hoi',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_08_care_linen_gabardine',
    domain: 'fabric_care',
    category: 'fabric_care',
    title: 'Hướng dẫn bảo quản Áo Sơ Mi Cuban Linen, Blazer Linen & Áo Khoác Nam',
    content:
      'Trang phục Linen Hữu Cơ (Blazer Linen Nam, Sơ Mi Cuban) và Gabardine/Taslan trượt nước (Áo Khoác Gió, Bomber) nên giặt chế độ nhẹ (delicate) trong túi giặt với nước lạnh. Sau khi giặt, giũ phẳng và treo trên móc gỗ bản rộng khi vải còn hơi ẩm để hạn chế nếp nhăn sâu và giữ cầu vai chuẩn. Với Linen là hơi ở mức nhiệt trung bình (150–180°C); với vải trượt nước Taslan không ủi nhiệt cao trực tiếp.',
    sourceUri: 'atelier://care/linen-gabardine-v2',
    metadata: {
      keywords: [
        'bao quan',
        'linen',
        'huu co',
        'gabardine',
        'taslan',
        'ao khoac gio',
        'moc go',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_09_care_merino_tweed_denim',
    domain: 'fabric_care',
    category: 'fabric_care',
    title: 'Hướng dẫn bảo quản Quần Jeans Denim, Giày Da Loafer & Nước Hoa EDP Nam',
    content:
      'Quần Jeans Denim nam nên lộn trái trước khi giặt nước lạnh riêng trong 2–3 lần đầu và hạn chế sấy nhiệt cao để giữ màu chàm cùng phom ống. Giày Loafer da bò và Ví/Thắt lưng da thật chỉ lau bằng khăn mềm ẩm và dưỡng xi chuyên dụng, tránh ngâm nước; Blazer dựng cầu vai ưu tiên giặt khô (dry clean). Nước hoa Nam EDP No.01–No.10 bảo quản nơi khô mát dưới 30°C, tránh ánh nắng trực tiếp để giữ trọn 3 tầng hương.',
    sourceUri: 'atelier://care/denim-leather-perfume-v2',
    metadata: {
      keywords: [
        'bao quan',
        'denim',
        'quan jeans',
        'giay da',
        'vi da',
        'nuoc hoa',
        'edp',
        'giat kho',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_10_dual_media_sop',
    domain: 'operations_sop',
    category: 'operations_sop',
    title: 'SOP kiểm định ảnh kép 2:3 Alpha (Giá treo 3D) & 3:4 Flat-lay (Thử đồ AI)',
    content:
      'Media Pipeline kiểm định tệp ảnh theo 3 tầng: xác thực Magic Bytes (loại bỏ tệp giả mạo định dạng), kiểm định ảnh Giá Treo 3D chuẩn tỷ lệ 2:3 (720×1080 WebP) bắt buộc có kênh trong suốt Alpha và tọa độ neo móc (hangerAnchorX, hangerAnchorY), và chuẩn hóa ảnh Thử Đồ AI tỷ lệ 3:4 (768×1024 WebP) nền sạch vào bucket atelier-garments. Mọi ảnh qua AI xử lý đều giữ trạng thái NHAP_AI và autoAttachAsTryOnGarment = false chờ duyệt.',
    sourceUri: 'atelier://sop/dual-media-pipeline-v1',
    metadata: {
      keywords: [
        'sop',
        '2:3',
        '3:4',
        'alpha',
        'flat-lay',
        'magic bytes',
        '720x1080',
        '768x1024',
        'nhap_ai',
      ],
      version: 'v1.0.0',
    },
  },
  {
    id: 'rag_doc_11_supplier_nhap_ai_sop',
    domain: 'operations_sop',
    category: 'operations_sop',
    title: 'Quy trình Thu mua Nội bộ PO/GRN & Đề xuất Nhập hàng AI HITL 2FA',
    content:
      'Toàn bộ hoạt động thu mua xưởng may tại TryVibe vận hành theo mô hình nội bộ trên Cổng Quản trị (không mở cổng đăng nhập riêng cho Nhà cung cấp). Chuyên viên Thu mua/Kho tạo Đơn đặt hàng (PO) theo ma trận Màu × Size, kiểm tra giá vốn (costPriceVnd bị che giấu Layer-5 với nhân sự không có quyền tài chính/thu mua), xuất phiếu PO PDF gửi xưởng và đối soát biên bản nhập kho GRN 3 chiều. Mọi đề xuất đơn nhập hàng do AI Copilot khởi tạo luôn khóa ở trạng thái chờ phê duyệt HITL (NHAP_AI), bắt buộc Quản lý kho hoặc Quản trị viên xác thực 2FA thủ công trước khi phát hành PO.',
    sourceUri: 'atelier://sop/internal-procurement-hitl-v2',
    metadata: {
      keywords: [
        'nha cung cap',
        'thu mua noi bo',
        'po_sent',
        'grn',
        'nhap_ai',
        'costpricevnd',
        '2fa',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_12_combo_payment_delivery',
    domain: 'storefront_service',
    category: 'storefront_service',
    title: 'Ưu đãi Phối đồ Combo Set, Thanh toán VietQR & Giao hàng Hỏa tốc',
    content:
      'Khi phối đồ tại Mix & Match Outfit Studio, khách hàng nhận ưu đãi Combo Set giảm 5% từ 2 sản phẩm và giảm 10% từ 3 sản phẩm trở lên. Thanh toán qua VietQR tự động đối soát với thời gian giữ tồn kho 15 phút chống bán quá tồn. TryVibe cung cấp 3 hình thức đóng gói (Túi vải Linen mộc miễn phí, Hộp lụa cổ điển và Hộp quà khắc tên ánh kim) cùng giao hỏa tốc nội thành 2 giờ.',
    sourceUri: 'atelier://service/combo-vietqr-delivery-v1',
    metadata: {
      keywords: [
        'combo',
        'phoi do',
        'vietqr',
        '15 phut',
        'giao hoa toc',
        'hop qua',
        'dong goi',
      ],
      version: 'v1.0.0',
    },
  },
  {
    id: 'rag_doc_13_shipping_delivery_policy',
    domain: 'storefront_service',
    category: 'storefront_service',
    title: 'Chính sách Giao Hàng Toàn Quốc, Đơn Tối Thiểu 50.000₫, Miễn Phí Vận Chuyển 100% & Hỏa Tốc 2 Giờ TryVibe Fashion Store',
    content:
      'TryVibe Fashion Store hỗ trợ giao hàng toàn quốc, áp dụng giá trị đơn đặt hàng trực tuyến tối thiểu từ 50.000₫ (không chặn mức tối thiểu khi mua trực tiếp tại quầy cửa hàng) và miễn phí giao hàng Freeship 100% (0₫ phí vận chuyển tiêu chuẩn) toàn quốc cho mọi đơn hàng từ 50.000₫ trở lên qua GHN, GHTK và ViettelPost (1–2 ngày tại TP.HCM/Hà Nội, 2–4 ngày tại các tỉnh thành khác). Dịch vụ giao hàng hỏa tốc nội thành 2 giờ qua AhaMove áp dụng cho đơn xác nhận trước 17h30 (miễn phí cho hội viên hạng Platinum và Diamond). Khách hàng được đồng kiểm ngoại quan trước khi nhận hàng.',
    sourceUri: 'atelier://policies/shipping-delivery-v2',
    metadata: {
      keywords: [
        'giao hang',
        'van chuyen',
        'phi ship',
        'freeship',
        '50000',
        '50k',
        'don toi thieu',
        'mien phi van chuyen',
        'hoa toc',
        '2 gio',
        'toan quoc',
        'bao lau nhan duoc',
        'dong kiem',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_14_payment_cod_vietqr_einvoice',
    domain: 'storefront_service',
    category: 'storefront_service',
    title: 'Chính sách Thanh toán COD, Chuyển khoản VietQR & Xuất Hóa đơn Điện tử VAT',
    content:
      'TryVibe Fashion Store chấp nhận 2 phương thức thanh toán chính thức: (1) Thanh toán tiền mặt khi nhận hàng (COD) toàn quốc cho đơn hàng giá trị dưới 5.000.000₫; (2) Chuyển khoản ngân hàng quét mã VietQR động đối soát tự động tức thì và giữ tồn kho độc quyền trong 15 phút (áp dụng cho mọi giá trị đơn hàng). Cửa hàng hỗ trợ xuất Hóa đơn điện tử GTGT (VAT) hợp lệ theo thông tin công ty/mã số thuế khách hàng đăng ký tại bước thanh toán; hóa đơn điện tử được phát hành qua email trong vòng 24 giờ sau khi đơn hàng chuyển sang trạng thái giao thành công (DELIVERED).',
    sourceUri: 'atelier://policies/payment-cod-vietqr-einvoice-v1',
    metadata: {
      keywords: [
        'thanh toan',
        'cod',
        'nhan hang tra tien',
        'chuyen khoan',
        'vietqr',
        'hoa don dien tu',
        'hoa don do',
        'vat',
        'gtgt',
        'ma so thue',
      ],
      version: 'v1.0.0',
    },
  },
  {
    id: 'rag_doc_15_vip_loyalty_tiers',
    domain: 'storefront_service',
    category: 'storefront_service',
    title: 'Chương trình Thành viên VIP 2 Trục (Chiết Khấu Trọn Đời 5%–15% & 6 Hạng Thẻ 12 Tháng)',
    content:
      'Chương trình khách hàng thân thiết TryVibe Fashion Store vận hành theo mô hình VIP 2 trục minh bạch: (1) Trục tích lũy trọn đời cấp chiết khấu VIP trực tiếp từ 5% đến tối đa 15% (+1% cho mỗi 1.000.000₫ tổng chi tiêu tích lũy hợp lệ, đạt trần 15% từ mốc 10.000.000₫), áp dụng trên sản phẩm nguyên giá hoặc mức giảm nền -5% (không cộng dồn chồng lên hàng Mới Mở Bán -20%, Flash Sale hay Outlet -30%..-63%); (2) Trục chi tiêu 12 tháng gần nhất xếp 6 hạng thẻ hưởng Ví ưu đãi sinh nhật & hoàn tiền: SLEEPING (0₫ trong 12 tháng), MEMBER (>0₫), SILVER (từ 1.000.000₫), GOLD (từ 5.000.000₫), PLATINUM (từ 10.000.000₫) và DIAMOND (từ 20.000.000₫). Hội viên quét mã vạch VIP động (tự làm mới mỗi 5 phút) tại quầy cửa hàng để nhận đúng quyền lợi.',
    sourceUri: 'atelier://policies/vip-loyalty-tiers-v2',
    metadata: {
      keywords: [
        'thanh vien',
        'hang vip',
        'loyalty',
        'tich diem',
        'sleeping',
        'member',
        'silver',
        'gold',
        'platinum',
        'diamond',
        '5%',
        '15%',
        'vi uu dai',
        'quyen loi',
        'chiet khau vip',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_16_styling_studio_3col_tryon_guide',
    domain: 'privacy_tryon',
    category: 'privacy_tryon',
    title: 'Hướng dẫn Xưởng Phối Đồ Nam 3 Cột & Thử Đồ Trực Tuyến Bảo Mật 15 Phút',
    content:
      'Xưởng Phối Đồ Nam 3 Cột của TryVibe Fashion Store cho phép khách hàng phối trang phục nam trực quan: Cột trái chọn thiết kế sẵn kho theo danh mục Áo, Quần, Áo khoác và Phụ kiện nam; Cột giữa hiển thị người mẫu Studio Nam chuẩn tỷ lệ Việt với hiệu ứng quét thay đồ mượt mà; Cột phải quản lý các khe trang phục (Áo trong, Áo khoác ngoài, Quần nam, Giày & Phụ kiện) và tự động tính ưu đãi Combo Set giảm 5% từ 2 món, giảm 10% từ 3 món khi thêm vào giỏ hàng. Lưu ý các sản phẩm Giày dép, Nước hoa và Phụ kiện nhỏ chỉ hiển thị phối lớp 2D và không đẩy vào phòng xử lý thử đồ trên thân người. Khi dùng Phòng Thử Đồ AI bằng ảnh cá nhân, ảnh tải lên và ảnh kết quả tự động xóa cứng vĩnh viễn sau đúng 15 phút.',
    sourceUri: 'atelier://guides/styling-studio-3col-tryon-15m-v2',
    metadata: {
      keywords: [
        'studio phoi do',
        'sanh phoi do',
        '3 cot',
        'nguoi mau nam',
        'quet thay do',
        'phong thu do',
        'thu do ai',
        '15 phut',
        'huong dan thu do',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'rag_doc_17_warranty_defect_rma_handling',
    domain: 'policy_rma',
    category: 'policy_rma',
    title: 'Chính sách Bảo hành 365 Ngày Đường May, Khóa Kéo & Đổi Mới 1–1 Khi Lỗi Nhà Sản Xuất',
    content:
      'TryVibe Fashion Store bảo hành miễn phí 365 ngày cho đường kim mũi chỉ, cúc bấm, khóa kéo áo quần/balo, keo đế giày dép và bề mặt khóa thắt lưng/ví da chính hãng (riêng Nước hoa EDP và Quần lót Boxer không áp dụng bảo hành 365 ngày). Trường hợp sản phẩm mới nhận có lỗi từ nhà sản xuất (rách vải, bung đường may, lỗi vòi xịt nước hoa trước khi dùng) hoặc giao nhầm mẫu/nhầm size, TryVibe hỗ trợ đổi mới 1–1 miễn phí 100% cước vận chuyển 2 chiều hoặc hoàn tiền trong 3–5 ngày làm việc khi khách hàng gửi mã đơn hàng hợp lệ kèm ảnh chụp thực tế trong thời hạn 14 ngày.',
    sourceUri: 'atelier://policies/warranty-defect-rma-v2',
    metadata: {
      keywords: [
        'bao hanh',
        '365 ngay',
        'duong may',
        'khoa keo',
        'san pham loi',
        'hang loi',
        'rach',
        'giao nham',
        '1 doi 1',
        '14 ngay',
        'loi nha san xuat',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'RULE_PROOF_VALIDATION',
    domain: 'policy',
    category: 'policy_rma',
    title: 'Thẻ Quy Tắc Chuẩn Hóa Chứng Từ Mua Hàng & Bảo Vệ Thông Tin Cá Nhân Nhạy Cảm',
    content:
      'Chứng từ mua hàng hợp lệ tại TryVibe Fashion Store gồm: (1) Biên lai bán lẻ có số biên lai định dạng BL-...; (2) Hóa đơn điện tử giá trị gia tăng có ký hiệu mẫu số 1C26TTR...; hoặc (3) Ảnh chụp màn hình lịch sử chuyển khoản ngân hàng / VietQR hiển thị rõ nội dung tham chiếu đơn hàng (ORD-... hoặc mã viết liền ORD.../BL...) cùng số tiền giao dịch. Trường hợp khách hàng gửi nhầm ảnh thẻ căn cước công dân, giấy tờ tùy thân (kể cả ảnh xoay ngang hay ngược 180 độ) hoặc ảnh mờ tối, không liên quan: hệ thống bảo mật tự động làm mờ ngay vùng thông tin cá nhân nhạy cảm và số tài khoản đầu trên ảnh để bảo vệ quyền riêng tư, thông báo lịch sự để khách hàng gửi lại biên lai BL-..., hóa đơn 1C26TTR... hoặc lịch sử chuyển khoản hợp lệ, đồng thời giữ nguyên phiên trò chuyện trực tuyến cùng trợ lý TryVibe AI mà không tự động đẩy vào hàng đợi nhân viên.',
    sourceUri: 'atelier://policies/rules/proof-validation-v1',
    metadata: {
      ruleCard: true,
      ruleId: 'RULE_PROOF_VALIDATION',
      keywords: [
        'chung tu mua hang',
        'bien lai',
        'bl-',
        '1c26ttr',
        'hoa don dien tu',
        'lich su chuyen khoan',
        'cccd',
        'cmnd',
        'can cuoc',
        'lam mo thong tin ca nhan',
        'anh mo',
        'khong phai hoa don',
      ],
      version: 'v1.0.0',
    },
  },
  {
    id: 'RULE_RETURN_EXCHANGE_POLICY',
    domain: 'policy',
    category: 'policy_rma',
    title: 'Thẻ Quy Tắc Thời Hạn Đổi Hàng 14 Ngày, Hàng Khuyến Mãi >=20% & Nhóm Vệ Sinh Cá Nhân',
    content:
      'Thời hạn đổi size và đổi hàng tại TryVibe Fashion Store là 14 ngày tính từ ngày đơn hàng giao thành công (delivered_at) áp dụng đồng nhất cho mọi khách hàng và mọi hạng thành viên (SLEEPING, MEMBER, SILVER, GOLD, PLATINUM, DIAMOND). Đơn hàng chỉ đủ điều kiện khi đã giao thành công, số ngày đổi trả còn lại từ 0 ngày trở lên, sản phẩm còn nguyên tem mác niêm phong TryVibe, chưa qua giặt ủi và không bám mùi lạ. Các sản phẩm giảm giá từ 20% trở lên (Mới Mở Bán -20%, Flash Sale, Outlet) chỉ hỗ trợ đổi size trên cùng mã sản phẩm cùng màu khi còn hàng. Nhóm sản phẩm vệ sinh cá nhân gồm Tất/vớ, Quần lót Boxer và Nước hoa EDP không áp dụng đổi trả theo nhu cầu cá nhân, chỉ đổi mới 1 đổi 1 khi có lỗi từ nhà sản xuất kèm ảnh chụp thực tế rõ vị trí lỗi.',
    sourceUri: 'atelier://policies/rules/return-exchange-policy-v2',
    metadata: {
      ruleCard: true,
      ruleId: 'RULE_RETURN_EXCHANGE_POLICY',
      keywords: [
        'quy tac doi tra',
        'han doi tra',
        '14 ngay',
        'member',
        'silver',
        'gold',
        'platinum',
        'diamond',
        'qua han doi tra',
        'con han doi tra',
        'nguyen tem mac',
        'chua giat la',
        'flash sale',
        'outlet',
        'boxer',
        'tat',
        'nuoc hoa',
        'anh san pham loi',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
    domain: 'policy',
    category: 'policy_rma',
    title: 'Thẻ Quy Tắc Đối Soát Mã Tham Chiếu Chưa Khớp & Chênh Lệch Số Tiền Thanh Toán',
    content:
      'Khi ảnh chứng từ chuyển khoản chưa tìm thấy đơn hàng khớp hoặc phát sinh chênh lệch số tiền so với giá trị đơn hàng trên hệ thống TryVibe Fashion Store: (1) Nếu mã tham chiếu trên nội dung chuyển khoản bị ghi thiếu ký tự, ghi nhầm hoặc thuộc tài khoản khác, trợ lý hướng dẫn khách hàng kiểm tra và nhắn trực tiếp mã đơn hàng chuẩn ORD-... hoặc số biên lai BL-... (hoặc xác thực mã OTP 6 số nếu đặt mua không đăng nhập); (2) Nếu số tiền trên biên lai chuyển khoản chênh lệch so với tổng thanh toán đơn hàng (chuyển dư hoặc chuyển thiếu do trừ mã giảm giá, phí vận chuyển hoặc gộp nhiều đơn), trợ lý thông báo minh bạch số tiền ghi nhận trên chứng từ, tổng giá trị đơn hàng và mức chênh lệch cụ thể, đồng thời hướng dẫn khách hàng xác nhận nguyên nhân để kết nối chuyên viên hỗ trợ hoàn tiền dư hoặc thanh toán bổ sung phần thiếu.',
    sourceUri: 'atelier://policies/rules/order-mismatch-troubleshooting-v1',
    metadata: {
      ruleCard: true,
      ruleId: 'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
      keywords: [
        'chenh lech so tien',
        'khong khop so tien',
        'chuyen du',
        'chuyen thieu',
        'sai noi dung chuyen khoan',
        'chua tim thay don hang',
        'doi soat thanh toan',
        'ma tham chieu chua khop',
      ],
      version: 'v1.0.0',
    },
  },
  {
    id: 'RULE_HUMAN_HANDOVER_SOP',
    domain: 'policy',
    category: 'policy_rma',
    title: 'Thẻ Quy Tắc Phân Định Tự Phục Vụ TryVibe AI & Kết Nối Chuyên Viên CSKH Con Người',
    content:
      'TryVibe Fashion Store vận hành cơ chế hỗ trợ thông minh 2 tầng: (1) Trợ lý TryVibe AI phục vụ tức thì 24/7 cho mọi câu hỏi tư vấn chất liệu, hướng dẫn giặt và bảo quản, tra cứu bảng size theo số đo thực tế, gợi ý phối đồ sẵn kho, giải đáp chính sách giao hàng/thành viên VIP/đổi trả và hướng dẫn chuẩn hóa ảnh chứng từ mà không làm gián đoạn khách hàng; (2) Hệ thống chỉ chuyển phiên vào hàng đợi chuyên viên CSKH con người trong 3 trường hợp thực chất: khách hàng chủ động yêu cầu gặp nhân viên tư vấn, đơn hàng đã xác minh hợp lệ còn hạn đổi trả và khách xác nhận gửi hồ sơ duyệt đổi trả, hoặc khiếu nại/đối soát chênh lệch cần thẩm định ngoại lệ từ 2 lượt trao đổi trở lên. Trong thời gian chờ chuyên viên nhận ca, khách hàng vẫn có thể bấm nút Quay lại hỏi TryVibe AI bất cứ lúc nào; chỉ khi chuyên viên chính thức bấm Tiếp quản phiên hỗ trợ thì trợ lý tự động mới tạm nghỉ để chuyên viên trao đổi trực tiếp 1–1.',
    sourceUri: 'atelier://policies/rules/human-handover-sop-v1',
    metadata: {
      ruleCard: true,
      ruleId: 'RULE_HUMAN_HANDOVER_SOP',
      keywords: [
        'gap nhan vien',
        'chuyen vien cskh',
        'ket noi nhan vien',
        'khi nao chuyen nhan vien',
        'quay lai hoi tryvibe ai',
        'ho tro con nguoi',
        'tiep quan phien',
      ],
      version: 'v1.0.0',
    },
  },
  {
    id: 'RULE_SIZE_EXCHANGE_POLICY',
    domain: 'policy',
    category: 'policy_rma',
    title: 'Thẻ Quy Tắc Đổi Size Sản Phẩm Nhanh 14 Ngày & Kiểm Tra Tồn Kho TryVibe Fashion Store',
    content:
      'Chính sách đổi size sản phẩm tại TryVibe Fashion Store áp dụng đồng nhất trong thời hạn 14 ngày tính từ ngày giao hàng thành công cho mọi khách hàng. Điều kiện sản phẩm đủ chuẩn đổi size: còn nguyên tem mác niêm phong TryVibe Fashion Store, chưa qua giặt ủi, chưa cắt sửa ống quần/phom áo và không có vết bẩn hay mùi hương lạ. Khi khách hàng cần đổi size áo (S–XXL), quần (28–36) hoặc giày dép (39–45) do mặc chật hoặc rộng, trợ lý kiểm tra tồn kho thực tế của cỡ lớn hơn hoặc nhỏ hơn cùng mã sản phẩm mà không yêu cầu chụp ảnh vết rách. Với hàng giảm giá từ 20% trở lên hoặc thanh lý cuối mùa (Final Sale), chỉ hỗ trợ đổi size trên cùng mã sản phẩm và cùng màu khi kho còn hàng; riêng Tất/vớ, Quần lót Boxer, Nước hoa EDP và phụ kiện Freesize không áp dụng đổi size theo nhu cầu cá nhân. Nếu cửa hàng giao nhầm size so với đơn đặt, TryVibe Fashion Store miễn phí 100% cước vận chuyển 2 chiều.',
    sourceUri: 'atelier://policies/rules/size-exchange-policy-v2',
    metadata: {
      ruleCard: true,
      ruleId: 'RULE_SIZE_EXCHANGE_POLICY',
      keywords: [
        'doi size',
        '14 ngay',
        'mac chat',
        'mac rong',
        'chat vai',
        'kich nguc',
        'rong eo',
        'tang size',
        'giam size',
        'len size',
        'xuong size',
        'freesize',
        'het size',
        'doi mau khac',
        'phi ship 2 chieu',
        'giao nham size',
        'final sale',
        'boxer',
        'tat',
        'nuoc hoa',
        'nguyen tem mac',
        'chua giat la',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'RULE_SIZE_OUTLIER_TALL_SLIM_CURVY',
    domain: 'policy',
    category: 'sizing',
    title: 'Thẻ Quy Tắc Tư Vấn Size Nam Ngoại Lệ: Dáng Cao Thanh Mảnh & Dáng Đậm Vòng Bụng',
    content:
      'Quy chuẩn tư vấn kích cỡ cho vóc dáng nam ngoại lệ tại TryVibe Fashion Store: (1) Nam dáng cao thanh mảnh (ví dụ chiều cao từ 180cm–190cm nhưng cân nặng chỉ 52–64kg, chênh lệch bậc chiều cao và cân nặng từ 2 bậc trở lên): tuyệt đối không chọn máy móc Size S hay Size M chỉ theo cân nặng vì tay áo sơ mi, chiều dài thân áo khoác/blazer, ống quần và cầu vai sẽ bị ngắn cộc hoặc kích vai. Nguyên tắc bắt buộc là ưu tiên bậc chiều cao, độ dài tay áo và rộng vai: chọn Size L hoặc Size XL (đặc biệt các thiết kế phom rộng F4 RELAXED hoặc F5 Boxy/oversized), giải thích rõ phần thân áo và vòng eo có độ rộng thoải mái tự nhiên khi khoác mở cúc hoặc sơ vin, đồng thời khuyến nghị dùng Phòng Thử Đồ AI để xem trước tỷ lệ lên dáng thực tế. (2) Nam dáng thấp đậm hoặc vòng ngực, vòng bụng lớn hơn bậc chiều cao từ 2 bậc trở lên: ưu tiên kích cỡ đủ thoải mái cho vòng ngực và vòng bụng (Size XL/XXL hoặc lưng quần 33–36) để không căng cúc, lưu ý lên lai nhẹ ống quần khi cần và xem trước qua Phòng Thử Đồ AI.',
    sourceUri: 'atelier://policies/rules/size-outlier-tall-slim-curvy-v2',
    metadata: {
      ruleCard: true,
      ruleId: 'RULE_SIZE_OUTLIER_TALL_SLIM_CURVY',
      keywords: [
        'size ngoai le',
        'dang cao gay',
        'cao thanh manh',
        '1m90',
        '190cm',
        '185cm',
        '180cm',
        '52kg',
        'ngan tay',
        'coc tay',
        'dai tay',
        'rong vai',
        'relaxed',
        'oversized',
        'dang thap day dan',
        'vong nguc',
        'vong eo',
        'len lai',
        'thu do ai',
        'tu van size',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'GUIDE_FABRIC_FIT_CHARACTERISTICS',
    domain: 'catalog',
    category: 'fabric_care',
    title: 'Cẩm Nang 5 Phom Nam (F1–F5 · RELAXED · REGULAR · TAILORED) & Chất Liệu TryVibe Fashion Store',
    content:
      'Hệ thống 5 phom dáng nam và chất liệu tại TryVibe Fashion Store giúp khách hàng chọn chuẩn cảm giác mặc: (1) Phom F1 Athletic ôm sát cơ thể cho vận động thể thao; F2 Slim / TAILORED ôm gọn tôn cầu vai và thân trên; F3 REGULAR đứng dáng chuẩn mực mặc đi làm và đi học mỗi ngày; F4 Loose / RELAXED dáng suông rộng thoải mái, thân thiện với người dáng cao thanh mảnh cần chiều dài tay và thân áo; F5 Boxy/Baggy vai trễ ống rộng hiện đại. (2) Chất liệu Linen hữu cơ và Oxford dệt thoi đứng phom, ít co giãn nên chừa độ cử động 2–4cm tại ngực và vai; Cotton Coolmax và Pique Bông Ai Cập thoáng khí, đàn hồi tự nhiên; Denim co giãn nhẹ và Ripstop bền bỉ giữ phom ống quần suốt ngày dài.',
    sourceUri: 'atelier://guides/fabric-fit-characteristics-v2',
    metadata: {
      guideCard: true,
      guideId: 'GUIDE_FABRIC_FIT_CHARACTERISTICS',
      keywords: [
        'f1',
        'f2',
        'f3',
        'f4',
        'f5',
        'relaxed',
        'dang suong',
        'regular',
        'tailored',
        'boxy',
        'baggy',
        'phom dang',
        'linen',
        'coolmax',
        'oxford',
        'pique',
        'denim',
        'ripstop',
        'cotton',
        'chat lieu',
        'do cu dong',
      ],
      version: 'v2.0.0',
    },
  },
  {
    id: 'GUIDE_OCCASION_STYLING_RULES',
    domain: 'catalog',
    category: 'storefront_service',
    title: 'Cẩm Nang Phối Đồ Nam Theo Dịp Mặc & Ngân Sách Gọn Gàng Tại TryVibe Fashion Store',
    content:
      'Nguyên tắc tư vấn phối đồ nam tinh gọn tại TryVibe Fashion Store tập trung chọn lọc 2–3 gợi ý sát nhất với dịp mặc, phom dáng F1–F5 và ngân sách khách nêu. (1) Công sở thanh lịch (The CEO): ưu tiên Áo Sơ Mi Oxford hoặc Áo Blazer Linen kết hợp Quần Tây Nam Xếp Ly cùng Giày Loafer da bò và Thắt lưng khóa kim tông đen/nâu lịch lãm. (2) Tiệc tối và hẹn hò ấn tượng (Seventy Seven): ưu tiên Áo Polo Dệt Kim Bông Ai Cập hoặc Sơ Mi Cuban Linen phối Quần Chinos/Jeans tối màu kèm Nước hoa Nam EDP No.01–No.10 lưu hương sâu. (3) Dạo phố cuối tuần & du lịch (Non Branded / The Weekend): ưu tiên Áo Thun Coolmax phom RELAXED phối Quần Short hoặc Cargo Ripstop, Dép EVA siêu nhẹ và Balo chống thấm; phối trọn bộ tại Xưởng Phối Đồ Nam nhận ưu đãi Combo Set giảm 5% từ 2 món và 10% từ 3 món.',
    sourceUri: 'atelier://guides/occasion-styling-rules-v2',
    metadata: {
      guideCard: true,
      guideId: 'GUIDE_OCCASION_STYLING_RULES',
      keywords: [
        'phoi do',
        'dip mac',
        'cong so thanh lich',
        'di lam',
        'tiec toi',
        'hen ho',
        'dao pho cuoi tuan',
        'ngan sach',
        'combo set',
        'goi y trang phuc',
        'blazer',
        'ao polo',
        'nuoc hoa',
      ],
      version: 'v2.0.0',
    },
  },
];

const RAG_SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS rag_documents (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'general',
  category TEXT NOT NULL DEFAULT 'general',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_uri TEXT NOT NULL DEFAULT '',
  metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  embedding vector(${EMBEDDING_DIM}) NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  parent_doc_id TEXT,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  embedding_status TEXT NOT NULL DEFAULT 'EMBEDDED',
  embedding_model TEXT NOT NULL DEFAULT 'nomic-embed-text'
);

CREATE TABLE IF NOT EXISTS ai_telemetry_events (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  portal TEXT NOT NULL DEFAULT 'ADMIN_PORTAL',
  role TEXT NOT NULL DEFAULT 'UNKNOWN',
  model TEXT NOT NULL DEFAULT 'unknown',
  tier INTEGER NOT NULL DEFAULT 0,
  latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  tokens_per_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'SUCCESS',
  tool_name TEXT,
  prompt_eval_count INTEGER NOT NULL DEFAULT 0,
  eval_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_telemetry_events_created_at
  ON ai_telemetry_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_telemetry_events_trace_id
  ON ai_telemetry_events (trace_id);

CREATE TABLE IF NOT EXISTS ai_copilot_feedback (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  session_id TEXT,
  portal TEXT NOT NULL DEFAULT 'ADMIN_PORTAL',
  actor_role TEXT NOT NULL DEFAULT 'UNKNOWN',
  role TEXT NOT NULL DEFAULT 'UNKNOWN',
  user_id TEXT NOT NULL DEFAULT 'anonymous',
  rating TEXT NOT NULL CHECK (rating IN ('UP', 'DOWN')),
  reason TEXT,
  prompt_text TEXT,
  response_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_copilot_feedback_created_at
  ON ai_copilot_feedback (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_copilot_feedback_trace_id
  ON ai_copilot_feedback (trace_id);
`;

export async function seedRagKnowledgeBase(
  store: PgVectorRagStore,
  docs: readonly RagKnowledgeDocument[] = ATELIER_RAG_KNOWLEDGE_DOCS,
): Promise<number> {
  return store.seedDocuments(docs);
}

function buildChunkRowId(parentDocId: string, chunkIndex: number): string {
  return chunkIndex === 0 ? parentDocId : `${parentDocId}::chunk_${chunkIndex}`;
}

function groupRowsIntoDocuments(
  rows: readonly RagDocumentRow[],
  includeChunks = false,
): RagStoredDocument[] {
  const grouped = new Map<string, RagDocumentRow[]>();
  for (const row of rows) {
    const logicalId = (row.parent_doc_id && row.parent_doc_id.trim()) || row.id;
    const bucket = grouped.get(logicalId);
    if (bucket) {
      bucket.push(row);
    } else {
      grouped.set(logicalId, [row]);
    }
  }

  const documents: RagStoredDocument[] = [];
  for (const [logicalId, docRows] of grouped.entries()) {
    docRows.sort(
      (a, b) => Number(a.chunk_index ?? 0) - Number(b.chunk_index ?? 0),
    );
    const primary = docRows[0];
    const rawMeta = parseMetadataJson(primary.metadata_jsonb);
    const fullContent =
      typeof rawMeta._fullContent === 'string' && rawMeta._fullContent.trim()
        ? rawMeta._fullContent
        : docRows.map((r) => r.content).join('\n\n');

    const anyActive = docRows.some((r) => r.is_active !== false);
    const latestUpdatedAt = docRows
      .map((r) => toIsoTimestamp(r.updated_at))
      .sort()
      .pop() ?? new Date().toISOString();

    const doc: RagStoredDocument = {
      id: logicalId,
      parentDocId: logicalId,
      title: primary.title,
      content: fullContent,
      category:
        (primary.category && primary.category.trim()) ||
        (primary.domain && primary.domain.trim()) ||
        'general',
      domain: (primary.domain && primary.domain.trim()) || 'general',
      sourceUri: primary.source_uri || `atelier://kb/${logicalId}`,
      version: Math.max(1, Number(primary.version ?? 1) || 1),
      isActive: anyActive,
      chunkCount: docRows.length,
      embeddingStatus:
        (primary.embedding_status && primary.embedding_status.trim()) || 'EMBEDDED',
      embeddingModel:
        (primary.embedding_model && primary.embedding_model.trim()) ||
        String(rawMeta.embedModel ?? 'nomic-embed-text'),
      updatedBy:
        (primary.updated_by && primary.updated_by.trim()) || 'system',
      updatedAt: latestUpdatedAt,
      metadata: stripInternalMetadata(rawMeta),
    };

    if (includeChunks) {
      doc.chunks = docRows.map((r) => ({
        id: r.id,
        chunkIndex: Number(r.chunk_index ?? 0),
        content: r.content,
        embeddingStatus:
          (r.embedding_status && r.embedding_status.trim()) || 'EMBEDDED',
        embeddingModel:
          (r.embedding_model && r.embedding_model.trim()) || doc.embeddingModel,
      }));
    }

    documents.push(doc);
  }

  return documents.sort((a, b) => {
    const timeCmp = b.updatedAt.localeCompare(a.updatedAt);
    if (timeCmp !== 0) {
      return timeCmp;
    }
    return a.id.localeCompare(b.id);
  });
}

export class PgVectorRagStore {
  public readonly indexSpec: RagVectorIndexSpec = { ...RAG_HNSW_INDEX_SPEC };

  private readonly databaseUrl: string;
  private readonly dbName: string;
  private readonly dataDirRoot?: string;
  private readonly connectTimeoutMs?: number;
  private readonly forcePglite?: boolean;
  private readonly rrfK: number;
  private readonly embeddingClient: OllamaEmbeddingClient;
  private readonly autoSeed: boolean;

  private db: AtelierDbClient | null = null;
  private initPromise: Promise<void> | null = null;
  private _hnswIndexActive = false;
  private _ftsIndexActive = false;

  constructor(options: PgVectorRagStoreOptions = {}) {
    this.databaseUrl =
      options.databaseUrl ??
      process.env.RAG_VECTOR_DATABASE_URL ??
      DEFAULT_RAG_DATABASE_URL;
    this.dbName = options.dbName ?? DEFAULT_RAG_DB_NAME;
    this.dataDirRoot = options.dataDirRoot;
    this.connectTimeoutMs = options.connectTimeoutMs;
    this.forcePglite = options.forcePglite;
    this.rrfK = options.rrfK ?? DEFAULT_RRF_K;
    this.embeddingClient =
      options.embeddingClient ??
      new OllamaEmbeddingClient({ dimension: EMBEDDING_DIM });
    this.autoSeed = options.autoSeed === true;
    if (options.dbClient) {
      this.db = options.dbClient;
      this._ftsIndexActive = options.ftsIndexActive === true;
    }
  }

  public get hnswIndexActive(): boolean {
    return this._hnswIndexActive;
  }

  public get ftsIndexActive(): boolean {
    return this._ftsIndexActive;
  }

  public getEmbeddingClient(): OllamaEmbeddingClient {
    return this.embeddingClient;
  }

  public async ensureInitialized(): Promise<AtelierDbClient> {
    if (this.db) {
      return this.db;
    }
    if (!this.initPromise) {
      this.initPromise = this.initializeInternal();
    }
    await this.initPromise;
    if (!this.db) {
      throw new Error('PgVectorRagStore failed to initialize rag_vector_db');
    }
    return this.db;
  }

  private async migrateLegacyVectorDimensionIfNeeded(
    client: AtelierDbClient,
  ): Promise<void> {
    try {
      const check = await client.query<{ vec_type: string }>(
        `SELECT format_type(a.atttypid, a.atttypmod) AS vec_type
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relname = 'rag_documents'
           AND n.nspname = current_schema()
           AND a.attname = 'embedding'
           AND NOT a.attisdropped
         LIMIT 1`,
      );
      const currentType = check.rows[0]?.vec_type;
      const expectedType = `vector(${EMBEDDING_DIM})`;
      if (currentType && currentType !== expectedType) {
        await client.exec('DROP TABLE IF EXISTS rag_documents');
      }
    } catch {
      // Table does not exist yet or schema introspection unavailable; CREATE TABLE IF NOT EXISTS handles it
    }
  }

  public async ensureSchema(explicitClient?: AtelierDbClient): Promise<{
    hnswIndexActive: boolean;
    ftsIndexActive: boolean;
    indexSpec: RagVectorIndexSpec;
    dbMode: AtelierDbMode;
  }> {
    const client = explicitClient ?? this.db ?? (await this.ensureInitialized());
    await client.exec('CREATE EXTENSION IF NOT EXISTS vector');
    await this.migrateLegacyVectorDimensionIfNeeded(client);
    await client.exec(RAG_SCHEMA_SQL);
    await client.exec(RAG_VERSIONING_ALTER_SQL);
    await client
      .exec(
        `ALTER TABLE ai_copilot_feedback ADD COLUMN IF NOT EXISTS actor_role TEXT NOT NULL DEFAULT 'UNKNOWN';`,
      )
      .catch(() => undefined);

    // 1. Check whether PostgreSQL / pgvector HNSW access method is supported before creating HNSW index
    let hnswSupported = client.mode === 'postgres';
    try {
      const amCheck = await client.query<{ has_hnsw: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_am WHERE amname = 'hnsw') AS has_hnsw`,
      );
      hnswSupported = Boolean(amCheck.rows[0]?.has_hnsw);
    } catch {
      hnswSupported = client.mode === 'postgres';
    }

    if (hnswSupported) {
      try {
        await client.exec(RAG_HNSW_INDEX_SQL);
        this._hnswIndexActive = true;
      } catch {
        this._hnswIndexActive = false;
      }
    } else {
      this._hnswIndexActive = false;
    }

    // 2. Full-Text Search GIN index (safe fallback if unavailable)
    try {
      await client.exec(RAG_FTS_INDEX_SQL);
      this._ftsIndexActive = true;
    } catch {
      this._ftsIndexActive = false;
    }

    return {
      hnswIndexActive: this._hnswIndexActive,
      ftsIndexActive: this._ftsIndexActive,
      indexSpec: this.indexSpec,
      dbMode: client.mode,
    };
  }

  private async initializeInternal(): Promise<void> {
    const client = await createIsolatedPgClient({
      databaseUrl: this.databaseUrl,
      dbName: this.dbName,
      enableVector: true,
      dataDirRoot: this.dataDirRoot,
      connectTimeoutMs: this.connectTimeoutMs,
      forcePglite: this.forcePglite,
    });
    try {
      try {
        await this.ensureSchema(client);
      } catch (schemaErr) {
        const msg =
          schemaErr instanceof Error ? schemaErr.message : String(schemaErr);
        const isRecoverableIndexOrRelCorruption =
          /could not open file\s+"?(?:base|global|pg_tblspc)\/|relfilenode|invalid page|index/i.test(
            msg,
          );
        if (!isRecoverableIndexOrRelCorruption) {
          throw schemaErr;
        }
        await client.exec('REINDEX TABLE rag_documents;');
        await this.ensureSchema(client);
      }
      this.db = client;
      if (this.autoSeed) {
        // Seed built-in fixture docs only when explicitly opted in (e.g. unit tests / AI evals)
        await this.seedDocuments(ATELIER_RAG_KNOWLEDGE_DOCS, { overwrite: false });
      }
    } catch (initErr) {
      this.db = null;
      this.initPromise = null;
      await client.close().catch(() => undefined);
      throw initErr;
    }
  }

  public getMode(): AtelierDbMode {
    return this.db?.mode ?? 'pglite';
  }

  public async getDbClient(): Promise<AtelierDbClient> {
    return this.ensureInitialized();
  }

  public async seedDocuments(
    docs: readonly RagKnowledgeDocument[] = ATELIER_RAG_KNOWLEDGE_DOCS,
    options: { overwrite?: boolean } = {},
  ): Promise<number> {
    const db = this.db ?? (await this.ensureInitialized());
    const overwrite = options.overwrite ?? true;

    let docsToProcess = docs;
    if (!overwrite) {
      const existingRes = await db.query<{ doc_key: string }>(
        'SELECT DISTINCT COALESCE(parent_doc_id, id) AS doc_key FROM rag_documents',
      );
      const existingKeys = new Set(existingRes.rows.map((r) => r.doc_key));
      docsToProcess = docs.filter((doc) => !existingKeys.has(doc.id));
    }

    if (docsToProcess.length === 0) {
      return 0;
    }

    const texts = docsToProcess.map(
      (doc) => `${doc.title} ${doc.content} ${doc.domain}`,
    );
    const batchResult = await this.embeddingClient.embedBatch(texts);
    let upserted = 0;

    for (let i = 0; i < docsToProcess.length; i += 1) {
      const doc = docsToProcess[i];
      const category = doc.category?.trim() || doc.domain || 'general';
      const embeddingVec =
        batchResult.embeddings[i] ?? computeDeterministicEmbedding768(texts[i]);
      const vectorLiteral = toPgVectorLiteral(embeddingVec);

      await db.query(
        `INSERT INTO rag_documents (
           id, parent_doc_id, chunk_index, domain, category, title, content,
           source_uri, metadata_jsonb, embedding, version, is_active,
           updated_by, updated_at, embedding_status, embedding_model
         )
         VALUES ($1, $1, 0, $2, $3, $4, $5, $6, $7::jsonb, $8::vector, 1, TRUE, 'system', NOW(), 'EMBEDDED', $9)
         ON CONFLICT (id) DO UPDATE SET
           parent_doc_id = EXCLUDED.parent_doc_id,
           chunk_index = EXCLUDED.chunk_index,
           domain = EXCLUDED.domain,
           category = EXCLUDED.category,
           title = EXCLUDED.title,
           content = EXCLUDED.content,
           source_uri = EXCLUDED.source_uri,
           metadata_jsonb = EXCLUDED.metadata_jsonb,
           embedding = EXCLUDED.embedding,
           embedding_status = 'EMBEDDED',
           embedding_model = EXCLUDED.embedding_model,
           updated_at = NOW()`,
        [
          doc.id,
          doc.domain,
          category,
          doc.title,
          doc.content,
          doc.sourceUri,
          JSON.stringify({
            ...(doc.metadata ?? {}),
            _fullContent: doc.content,
            embedModel: batchResult.model,
            embedDim: batchResult.dimension,
          }),
          vectorLiteral,
          batchResult.model,
        ],
      );
      upserted += 1;
    }

    return upserted;
  }

  public async getDocumentCount(includeInactive = false): Promise<number> {
    const db = await this.ensureInitialized();
    const res = await db.query<{ count: string | number }>(
      includeInactive
        ? 'SELECT COUNT(*)::int AS count FROM rag_documents'
        : 'SELECT COUNT(*)::int AS count FROM rag_documents WHERE is_active = TRUE',
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  public async getCorpusSummary(): Promise<RagCorpusSummary> {
    const db = await this.ensureInitialized();
    const res = await db.query<{
      total_chunks: number | string;
      active_chunks: number | string;
      total_docs: number | string;
      active_docs: number | string;
      latest_model: string | null;
    }>(
      `SELECT
         COUNT(*)::int AS total_chunks,
         COALESCE(SUM(CASE WHEN is_active THEN 1 ELSE 0 END), 0)::int AS active_chunks,
         COUNT(DISTINCT COALESCE(parent_doc_id, id))::int AS total_docs,
         COUNT(DISTINCT CASE WHEN is_active THEN COALESCE(parent_doc_id, id) END)::int AS active_docs,
         MAX(NULLIF(embedding_model, '')) AS latest_model
       FROM rag_documents`,
    );
    const row = res.rows[0];
    return {
      activeDocuments: Number(row?.active_docs ?? 0),
      totalDocuments: Number(row?.total_docs ?? 0),
      activeChunks: Number(row?.active_chunks ?? 0),
      totalChunks: Number(row?.total_chunks ?? 0),
      embeddingModel: row?.latest_model || this.embeddingClient.getModel(),
      embeddingDim: this.embeddingClient.getDimension(),
      hnswIndexActive: this._hnswIndexActive,
      ftsIndexActive: this._ftsIndexActive,
      indexSpec: this.indexSpec,
      dbMode: this.getMode(),
    };
  }

  public async listDocuments(
    filter: ListRagDocumentsFilter = {},
  ): Promise<RagStoredDocument[]> {
    const db = await this.ensureInitialized();
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (!filter.includeInactive) {
      conditions.push('is_active = TRUE');
    }
    if (filter.category && filter.category.trim() && filter.category !== 'all') {
      params.push(filter.category.trim());
      conditions.push(`category = $${params.length}`);
    }
    if (filter.domain && filter.domain.trim() && filter.domain !== 'all') {
      params.push(filter.domain.trim());
      conditions.push(`domain = $${params.length}`);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await db.query<RagDocumentRow>(
      `SELECT
         id, parent_doc_id, chunk_index, domain, category, title, content,
         source_uri, version, is_active, embedding_status, embedding_model,
         updated_by, updated_at, metadata_jsonb
       FROM rag_documents
       ${whereClause}
       ORDER BY updated_at DESC, chunk_index ASC`,
      params,
    );

    const grouped = groupRowsIntoDocuments(res.rows, false);
    const searchQuery = filter.q ? foldVietnamese(filter.q) : '';
    if (!searchQuery) {
      return grouped;
    }

    return grouped.filter((doc) => {
      const haystack = foldVietnamese(
        `${doc.id} ${doc.title} ${doc.content} ${doc.category} ${doc.domain} ${doc.sourceUri}`,
      );
      return haystack.includes(searchQuery);
    });
  }

  public async getDocument(id: string): Promise<RagStoredDocument | null> {
    const cleanId = id.trim();
    if (!cleanId) {
      return null;
    }
    const db = await this.ensureInitialized();
    const res = await db.query<RagDocumentRow>(
      `SELECT
         id, parent_doc_id, chunk_index, domain, category, title, content,
         source_uri, version, is_active, embedding_status, embedding_model,
         updated_by, updated_at, metadata_jsonb
       FROM rag_documents
       WHERE parent_doc_id = $1 OR id = $1
       ORDER BY chunk_index ASC`,
      [cleanId],
    );
    if (res.rows.length === 0) {
      return null;
    }
    const docs = groupRowsIntoDocuments(res.rows, true);
    return docs[0] ?? null;
  }

  public async createDocument(
    input: CreateRagDocumentInput,
  ): Promise<RagStoredDocument> {
    const db = await this.ensureInitialized();
    const title = input.title.trim();
    const content = input.content.trim();
    if (!title) {
      throw new Error('Document title is required');
    }
    if (!content) {
      throw new Error('Document content is required');
    }

    const docId =
      input.id?.trim() ||
      `rag_doc_${slugifyDocId(title)}_${randomUUID().slice(0, 6)}`;
    const existing = await this.getDocument(docId);
    if (existing) {
      throw new Error(`RAG document with id "${docId}" already exists`);
    }

    const category =
      input.category?.trim() || input.domain?.trim() || 'general';
    const domain = input.domain?.trim() || category;
    const sourceUri =
      input.sourceUri?.trim() || `atelier://kb/${category}/${docId}`;
    const updatedBy = input.updatedBy?.trim() || 'admin';
    const baseMetadata = stripInternalMetadata(input.metadata ?? {});

    const chunks = chunkRagDocument(title, content, {
      maxChunkChars: input.maxChunkChars,
      overlapChars: input.overlapChars,
    });
    const embedInputs = chunks.map(
      (chunk) => `${title} ${chunk.content} ${domain} ${category}`,
    );
    const batchResult = await this.embeddingClient.embedBatch(embedInputs);

    await db.transaction(async (tx) => {
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        const rowId = buildChunkRowId(docId, chunk.chunkIndex);
        const vec =
          batchResult.embeddings[i] ??
          computeDeterministicEmbedding768(embedInputs[i]);
        const vectorLiteral = toPgVectorLiteral(vec);

        await tx.query(
          `INSERT INTO rag_documents (
             id, parent_doc_id, chunk_index, domain, category, title, content,
             source_uri, metadata_jsonb, embedding, version, is_active,
             updated_by, updated_at, embedding_status, embedding_model
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::vector, 1, TRUE, $11, NOW(), 'EMBEDDED', $12)`,
          [
            rowId,
            docId,
            chunk.chunkIndex,
            domain,
            category,
            title,
            chunk.content,
            sourceUri,
            JSON.stringify({
              ...baseMetadata,
              _fullContent: content,
              embedModel: batchResult.model,
              embedDim: batchResult.dimension,
              totalChunks: chunks.length,
            }),
            vectorLiteral,
            updatedBy,
            batchResult.model,
          ],
        );
      }
    });

    const created = await this.getDocument(docId);
    if (!created) {
      throw new Error(`Failed to reload newly created RAG document "${docId}"`);
    }
    return created;
  }

  public async updateDocument(
    id: string,
    patch: UpdateRagDocumentInput,
  ): Promise<{ before: RagStoredDocument; after: RagStoredDocument } | null> {
    const db = await this.ensureInitialized();
    const before = await this.getDocument(id);
    if (!before) {
      return null;
    }

    const nextTitle = patch.title !== undefined ? patch.title.trim() : before.title;
    const nextContent =
      patch.content !== undefined ? patch.content.trim() : before.content;
    if (!nextTitle) {
      throw new Error('Document title cannot be empty');
    }
    if (!nextContent) {
      throw new Error('Document content cannot be empty');
    }

    const nextCategory =
      patch.category !== undefined && patch.category.trim()
        ? patch.category.trim()
        : before.category;
    const nextDomain =
      patch.domain !== undefined && patch.domain.trim()
        ? patch.domain.trim()
        : patch.category !== undefined && patch.category.trim()
          ? patch.category.trim()
          : before.domain;
    const nextSourceUri =
      patch.sourceUri !== undefined && patch.sourceUri.trim()
        ? patch.sourceUri.trim()
        : before.sourceUri;
    const nextIsActive =
      patch.isActive !== undefined ? Boolean(patch.isActive) : before.isActive;
    const nextUpdatedBy = patch.updatedBy?.trim() || 'admin';
    const nextVersion = before.version + 1;
    const nextMetadata = stripInternalMetadata({
      ...before.metadata,
      ...(patch.metadata ?? {}),
    });

    const chunks = chunkRagDocument(nextTitle, nextContent, {
      maxChunkChars: patch.maxChunkChars,
      overlapChars: patch.overlapChars,
    });
    const embedInputs = chunks.map(
      (chunk) => `${nextTitle} ${chunk.content} ${nextDomain} ${nextCategory}`,
    );
    const batchResult = await this.embeddingClient.embedBatch(embedInputs);

    await db.transaction(async (tx) => {
      await tx.query(
        'DELETE FROM rag_documents WHERE parent_doc_id = $1 OR id = $1',
        [before.id],
      );

      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        const rowId = buildChunkRowId(before.id, chunk.chunkIndex);
        const vec =
          batchResult.embeddings[i] ??
          computeDeterministicEmbedding768(embedInputs[i]);
        const vectorLiteral = toPgVectorLiteral(vec);

        await tx.query(
          `INSERT INTO rag_documents (
             id, parent_doc_id, chunk_index, domain, category, title, content,
             source_uri, metadata_jsonb, embedding, version, is_active,
             updated_by, updated_at, embedding_status, embedding_model
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::vector, $11, $12, $13, NOW(), 'EMBEDDED', $14)`,
          [
            rowId,
            before.id,
            chunk.chunkIndex,
            nextDomain,
            nextCategory,
            nextTitle,
            chunk.content,
            nextSourceUri,
            JSON.stringify({
              ...nextMetadata,
              _fullContent: nextContent,
              embedModel: batchResult.model,
              embedDim: batchResult.dimension,
              totalChunks: chunks.length,
            }),
            vectorLiteral,
            nextVersion,
            nextIsActive,
            nextUpdatedBy,
            batchResult.model,
          ],
        );
      }
    });

    const after = await this.getDocument(before.id);
    if (!after) {
      throw new Error(`Failed to reload updated RAG document "${before.id}"`);
    }
    return { before, after };
  }

  public async softDeleteDocument(
    id: string,
    updatedBy = 'admin',
  ): Promise<{
    before: RagStoredDocument;
    after: RagStoredDocument;
    deactivated: true;
  } | null> {
    const db = await this.ensureInitialized();
    const before = await this.getDocument(id);
    if (!before) {
      return null;
    }

    const actor = updatedBy.trim() || 'admin';
    await db.query(
      `UPDATE rag_documents
       SET is_active = FALSE, updated_by = $2, updated_at = NOW()
       WHERE parent_doc_id = $1 OR id = $1`,
      [before.id, actor],
    );

    const after = await this.getDocument(before.id);
    if (!after) {
      throw new Error(`Failed to reload soft-deleted RAG document "${before.id}"`);
    }
    return { before, after, deactivated: true };
  }

  public async reindexDocuments(
    options: RagReindexOptions = {},
  ): Promise<RagReindexResult> {
    const startedAt = Date.now();
    const db = await this.ensureInitialized();
    await this.ensureSchema(db);

    const activeDocs = await this.listDocuments({ includeInactive: false });
    const idFilter =
      Array.isArray(options.documentIds) && options.documentIds.length > 0
        ? new Set(options.documentIds.map((d) => d.trim()).filter(Boolean))
        : null;
    const targetDocs = idFilter
      ? activeDocs.filter((doc) => idFilter.has(doc.id))
      : activeDocs;

    const actor = options.updatedBy?.trim() || 'system-reindex';
    let reindexedChunks = 0;
    let lastEmbeddingModel = this.embeddingClient.getModel();
    let usedFallbackEmbedding = false;

    for (const doc of targetDocs) {
      const chunks = chunkRagDocument(doc.title, doc.content, {
        maxChunkChars: options.maxChunkChars,
        overlapChars: options.overlapChars,
      });
      const embedInputs = chunks.map(
        (chunk) => `${doc.title} ${chunk.content} ${doc.domain} ${doc.category}`,
      );
      const batchResult = await this.embeddingClient.embedBatch(embedInputs);
      lastEmbeddingModel = batchResult.model;
      if (batchResult.usedFallback) {
        usedFallbackEmbedding = true;
      }

      await db.transaction(async (tx) => {
        await tx.query(
          'DELETE FROM rag_documents WHERE parent_doc_id = $1 OR id = $1',
          [doc.id],
        );

        for (let i = 0; i < chunks.length; i += 1) {
          const chunk = chunks[i];
          const rowId = buildChunkRowId(doc.id, chunk.chunkIndex);
          const vec =
            batchResult.embeddings[i] ??
            computeDeterministicEmbedding768(embedInputs[i]);
          const vectorLiteral = toPgVectorLiteral(vec);

          await tx.query(
            `INSERT INTO rag_documents (
               id, parent_doc_id, chunk_index, domain, category, title, content,
               source_uri, metadata_jsonb, embedding, version, is_active,
               updated_by, updated_at, embedding_status, embedding_model
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::vector, $11, TRUE, $12, NOW(), 'EMBEDDED', $13)`,
            [
              rowId,
              doc.id,
              chunk.chunkIndex,
              doc.domain,
              doc.category,
              doc.title,
              chunk.content,
              doc.sourceUri,
              JSON.stringify({
                ...stripInternalMetadata(doc.metadata),
                _fullContent: doc.content,
                embedModel: batchResult.model,
                embedDim: batchResult.dimension,
                totalChunks: chunks.length,
              }),
              vectorLiteral,
              doc.version,
              actor,
              batchResult.model,
            ],
          );
          reindexedChunks += 1;
        }
      });
    }

    return {
      reindexedDocuments: targetDocs.length,
      reindexedChunks,
      embeddingModel: lastEmbeddingModel,
      embeddingDim: EMBEDDING_DIM,
      usedFallbackEmbedding,
      durationMs: Math.max(0, Date.now() - startedAt),
      hnswIndexActive: this._hnswIndexActive,
      indexSpec: this.indexSpec,
      dbMode: this.getMode(),
    };
  }

  public async searchSemantic(
    query: string,
    options: RagSearchOptions = {},
  ): Promise<RagDocumentHit[]> {
    const db = await this.ensureInitialized();
    const topK = options.topK ?? 5;
    const embedded = await this.embeddingClient.embed(query);
    const queryVec = toPgVectorLiteral(embedded.embedding);

    const conditions = ['is_active = TRUE'];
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

    params.push(topK);
    const limitParam = `$${params.length}`;

    const res = await db.query<RagDocumentRow>(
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
          provider: this._hnswIndexActive ? 'pgvector-hnsw' : 'pgvector',
          hnswIndexActive: this._hnswIndexActive,
          embedModel: row.embedding_model || embedded.model,
          embedDim: embedded.dimension,
          embedFallback: embedded.usedFallback,
          dbName: this.dbName,
          dbMode: db.mode,
          domain: row.domain,
          category: row.category || row.domain || 'general',
          sourceUri: row.source_uri,
          version: Number(row.version ?? 1),
          parentDocId: row.parent_doc_id || row.id,
          chunkIndex: Number(row.chunk_index ?? 0),
          l2Distance: Number(Number(row.l2_dist ?? 0).toFixed(4)),
        },
      }));
  }

  private scoreKeywordCandidateRows(
    rows: readonly RagDocumentRow[],
    foldedQuery: string,
    queryTokens: readonly string[],
    queryBigrams: readonly string[],
    topK: number,
    usedPostgresFts: boolean,
  ): RagDocumentHit[] {
    const scored: RagDocumentHit[] = [];

    for (const row of rows) {
      const meta = parseMetadataJson(row.metadata_jsonb);
      const keywords = Array.isArray(meta.keywords)
        ? meta.keywords.map((k) => foldVietnamese(String(k)))
        : [];
      const foldedTitle = foldVietnamese(row.title);
      const foldedContent = foldVietnamese(row.content);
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

      const ftsRank = usedPostgresFts ? Math.max(0, Number(row.fts_rank ?? 0)) : 0;
      const blendedScore = usedPostgresFts ? lexicalScore + ftsRank * 10 : lexicalScore;

      if (blendedScore > 0.45 || (usedPostgresFts && ftsRank > 0)) {
        scored.push({
          sourceId: row.id,
          title: row.title,
          snippet: row.content,
          score: Number(blendedScore.toFixed(4)),
          metadata: {
            provider: usedPostgresFts ? 'pg-fts-ts-rank-cd' : 'rag-lexical-keyword',
            ...(usedPostgresFts ? { ftsRank: Number(ftsRank.toFixed(6)) } : {}),
            domain: row.domain,
            category: row.category || row.domain || 'general',
            sourceUri: row.source_uri,
            version: Number(row.version ?? 1),
            parentDocId: row.parent_doc_id || row.id,
            chunkIndex: Number(row.chunk_index ?? 0),
          },
        });
      }
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, topK);
  }

  public async searchKeyword(
    query: string,
    options: RagSearchOptions = {},
  ): Promise<RagDocumentHit[]> {
    const db = await this.ensureInitialized();
    const topK = Math.max(1, Math.floor(options.topK ?? 5));
    const trimmedQuery = query.trim();
    const foldedQuery = foldVietnamese(trimmedQuery);
    if (!foldedQuery) {
      return [];
    }

    const queryTokens = foldedQuery.split(' ').filter((t) => t.length >= 2);
    const queryBigrams: string[] = [];
    for (let i = 0; i + 1 < queryTokens.length; i += 1) {
      queryBigrams.push(`${queryTokens[i]} ${queryTokens[i + 1]}`);
    }

    const domainFilter =
      typeof options.filters?.domain === 'string'
        ? options.filters.domain.trim()
        : '';
    const categoryFilter =
      typeof options.filters?.category === 'string'
        ? options.filters.category.trim()
        : '';
    const excludeInternalSop = options.filters?.excludeInternalSop === true;

    // 1. PostgreSQL 16 GIN-indexed `ts_rank_cd` + `plainto_tsquery('simple', $1)` fast path
    //    blended with Vietnamese-folded lexical/bigram/metadata-keyword signals.
    //    Falls back seamlessly when running on PGlite, when FTS returns 0 rows (e.g. unaccented query),
    //    or if the FTS query fails.
    if (db.mode === 'postgres' && this._ftsIndexActive) {
      try {
        const ftsSpec = buildPostgresFtsKeywordQuery(trimmedQuery, {
          topK,
          domainFilter,
          categoryFilter,
          excludeInternalSop,
        });
        const ftsRes = await db.query<RagDocumentRow>(ftsSpec.sql, ftsSpec.params);
        if (ftsRes.rows.length > 0) {
          const ftsScored = this.scoreKeywordCandidateRows(
            ftsRes.rows,
            foldedQuery,
            queryTokens,
            queryBigrams,
            topK,
            true,
          );
          if (ftsScored.length > 0) {
            return ftsScored;
          }
        }
      } catch {
        // Graceful fallback to Vietnamese-folded in-process lexical scorer below
      }
    }

    // 2. Fallback / PGlite path: Vietnamese-folded in-process lexical/bigram/keyword scorer
    const conditions = ['is_active = TRUE'];
    const params: unknown[] = [];
    if (domainFilter && domainFilter !== 'all') {
      params.push(domainFilter);
      conditions.push(`domain = $${params.length}`);
    }
    if (categoryFilter && categoryFilter !== 'all') {
      params.push(categoryFilter);
      conditions.push(`category = $${params.length}`);
    }
    if (excludeInternalSop) {
      conditions.push(`domain <> 'operations_sop'`);
      conditions.push(`category <> 'operations_sop'`);
    }

    const res = await db.query<RagDocumentRow>(
      `SELECT
         id, parent_doc_id, chunk_index, domain, category, title, content,
         source_uri, version, embedding_model, metadata_jsonb
       FROM rag_documents
       WHERE ${conditions.join(' AND ')}`,
      params,
    );

    return this.scoreKeywordCandidateRows(
      res.rows,
      foldedQuery,
      queryTokens,
      queryBigrams,
      topK,
      false,
    );
  }

  public asSemanticProvider(): VectorSearchProvider {
    return {
      search: (q, opts) => this.searchSemantic(q, opts),
    };
  }

  public asKeywordProvider(): KeywordSearchProvider {
    return {
      search: (q, opts) => this.searchKeyword(q, opts),
    };
  }

  public createHybridRetriever(
    options: { rrfK?: number; topK?: number; minRrfScore?: number } = {},
  ): HybridRagRetriever {
    return new HybridRagRetriever({
      semanticProvider: this.asSemanticProvider(),
      keywordProvider: this.asKeywordProvider(),
      rrfK: options.rrfK ?? this.rrfK,
      topK: options.topK ?? 5,
      minRrfScore: options.minRrfScore ?? 0.005,
    });
  }

  public async testRetrieval(
    query: string,
    options: RagTestRetrievalOptions = {},
  ): Promise<RagTestRetrievalResult> {
    const startedAt = performance.now();
    await this.ensureInitialized();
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

    if (!normalizedQuery) {
      return {
        status: 'NO_GROUNDED_EVIDENCE',
        query: normalizedQuery,
        rrfK: this.rrfK,
        latencyMs: Number((performance.now() - startedAt).toFixed(2)),
        hnswIndexActive: this._hnswIndexActive,
        indexSpec: this.indexSpec,
        embeddingModel: this.embeddingClient.getModel(),
        embeddingDim: this.embeddingClient.getDimension(),
        dbMode: this.getMode(),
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
      this.searchSemantic(normalizedQuery, searchOpts),
      this.searchKeyword(normalizedQuery, searchOpts),
    ]);

    const fused = reciprocalRankFusion(
      semanticHits,
      keywordHits,
      this.rrfK,
    ).slice(0, limit);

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
      rrfK: this.rrfK,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      hnswIndexActive: this._hnswIndexActive,
      indexSpec: this.indexSpec,
      embeddingModel: this.embeddingClient.getModel(),
      embeddingDim: this.embeddingClient.getDimension(),
      dbMode: this.getMode(),
      passages,
      citations,
    };
  }

  public async queryHybrid(
    query: string,
    options: RagSearchOptions = {},
  ): Promise<HybridRagQueryOutput> {
    await this.ensureInitialized();
    const retriever = this.createHybridRetriever({
      topK: options.topK ?? 5,
    });
    const result: HybridRagResult = await retriever.retrieve(query, options);

    if (result.status === 'NO_GROUNDED_EVIDENCE') {
      return {
        status: 'NO_GROUNDED_EVIDENCE',
        query: result.query,
        answer: 'NO_GROUNDED_EVIDENCE',
        passages: [],
        citations: [],
        rrfK: result.rrfK,
        dbMode: this.getMode(),
      };
    }

    const topPassages = result.fusedHits.slice(0, 3).map((hit) => ({
      sourceId: hit.sourceId,
      title: hit.title,
      content: hit.snippet,
      domain: String(hit.metadata?.domain ?? 'atelier_kb'),
      category: String(
        hit.metadata?.category ?? hit.metadata?.domain ?? 'general',
      ),
      sourceUri: String(
        hit.metadata?.sourceUri ?? `atelier://kb/${hit.sourceId}`,
      ),
      score: hit.score,
    }));

    const answer = topPassages
      .map((p) => `[${p.title}] ${p.content}`)
      .join('\n\n');

    return {
      status: 'GROUNDED',
      query: result.query,
      answer,
      passages: topPassages,
      citations: result.citations,
      rrfK: result.rrfK,
      dbMode: this.getMode(),
    };
  }

  public async close(): Promise<void> {
    if (this.db) {
      const current = this.db;
      this.db = null;
      this.initPromise = null;
      await current.close();
    }
  }
}
