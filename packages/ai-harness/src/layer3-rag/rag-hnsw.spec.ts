import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AtelierDbClient } from '@atelier/db-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OllamaEmbeddingClient } from '../layer1-models';
import {
  DEFAULT_RRF_K,
  PgVectorRagStore,
  RAG_FTS_INDEX_SQL,
  RAG_HNSW_INDEX_SPEC,
  RAG_HNSW_INDEX_SQL,
  RAG_VERSIONING_ALTER_SQL,
  buildPostgresFtsKeywordQuery,
  chunkRagDocument,
} from './index';

describe('Layer 3 RAG — Context-Overlapping Chunking, HNSW DDL & Dynamic Versioning CRUD', () => {
  const tempDirs: string[] = [];
  const openStores: PgVectorRagStore[] = [];

  afterEach(async () => {
    while (openStores.length > 0) {
      const store = openStores.pop();
      if (store) {
        await store.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createIsolatedTestStore(options: { autoSeed?: boolean } = {}): PgVectorRagStore {
    const dir = mkdtempSync(join(tmpdir(), 'atelier-rag-hnsw-spec-'));
    tempDirs.push(dir);
    const store = new PgVectorRagStore({
      dbName: 'rag_hnsw_unit_test',
      dataDirRoot: dir,
      forcePglite: true,
      embeddingClient: new OllamaEmbeddingClient({ offlineMode: true, dimension: 768 }),
      ...(options.autoSeed !== undefined ? { autoSeed: options.autoSeed } : {}),
    });
    openStores.push(store);
    return store;
  }

  it('keeps short Vietnamese documents as single chunk 0 and chunks long documents with title prefix and overlap', () => {
    const shortChunks = chunkRagDocument(
      'Chính sách Đổi Size',
      'Khách hàng được đổi size miễn phí trong vòng 7–14 ngày kể từ ngày nhận hàng.',
    );
    expect(shortChunks).toHaveLength(1);
    expect(shortChunks[0]?.chunkIndex).toBe(0);
    expect(shortChunks[0]?.chunk_index).toBe(0);
    expect(shortChunks[0]?.totalChunks).toBe(1);

    const longVietnameseDoc = [
      'Bộ sưu tập TryVibe Fashion Atelier 2026 sử dụng lụa tơ tằm Bảo Lộc 19 momme dệt thủ công kết hợp đường cắt may chuẩn phom dáng Việt Nam. Mỗi sản phẩm đều trải qua ba vòng kiểm định đường kim mũi chỉ nghiêm ngặt trước khi đóng gói vào hộp lụa cổ điển.',
      'Hướng dẫn bảo quản áo len cashmere và lụa tơ tằm yêu cầu giặt tay nhẹ nhàng bằng nước mát dưới 28 độ C cùng dung dịch giặt độ pH trung tính. Tuyệt đối không sử dụng chất tẩy clo, không vắt xoắn mạnh tay và luôn thấm khô bằng khăn bông trắng trước khi phơi ngang trong bóng râm.',
      'Chính sách bảo hành cúc ngọc trai và chỉnh sửa gấu áo miễn phí trọn đời áp dụng cho toàn bộ đơn hàng có mã xác thực Atelier Authenticity Tag tại hệ thống showroom Hà Nội và Thành phố Hồ Chí Minh. Khách hàng chỉ cần xuất trình mã đơn hàng để nghệ nhân rập trực tiếp đo chỉnh trong vòng 48 giờ làm việc.',
      'Đối với các đơn hàng đặt may đo cá nhân hóa hoặc đổi size RMA hai chiều, bưu tá chuyên trách sẽ giao sản phẩm mới đồng thời thu hồi sản phẩm cần đổi tận cửa mà không phát sinh phụ phí vận chuyển nội thành.',
    ].join('\n\n');

    const chunks = chunkRagDocument('Cẩm nang Chăm sóc & Bảo hành Atelier 2026', longVietnameseDoc, {
      maxChunkChars: 340,
      overlapChars: 80,
    });

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0]?.chunk_index).toBe(0);
    expect(chunks[0]?.totalChunks).toBe(chunks.length);

    for (let i = 1; i < chunks.length; i += 1) {
      const prev = chunks[i - 1];
      const curr = chunks[i];
      expect(curr.chunk_index).toBe(i);
      expect(curr.chunkIndex).toBe(i);
      expect(curr.content.startsWith('[Cẩm nang Chăm sóc & Bảo hành Atelier 2026] ')).toBe(true);
      // Verify meaningful overlap between consecutive chunks
      const prevWords = prev.content
        .replace(/^\[[^\]]+\]\s*/, '')
        .split(/\s+/)
        .slice(-6)
        .filter((w) => w.length >= 3);
      const overlapFound = prevWords.some((word) => curr.content.includes(word));
      expect(overlapFound).toBe(true);
    }
  });

  it('ships valid idempotent HNSW (m=16, ef_construction=64) & FTS GIN migration DDL', () => {
    expect(RAG_HNSW_INDEX_SPEC).toEqual({
      type: 'hnsw',
      opClass: 'vector_cosine_ops',
      m: 16,
      efConstruction: 64,
    });
    expect(RAG_HNSW_INDEX_SQL).toContain('USING hnsw (embedding vector_cosine_ops)');
    expect(RAG_HNSW_INDEX_SQL).toContain('WITH (m = 16, ef_construction = 64)');
    expect(RAG_FTS_INDEX_SQL).toContain("USING gin (to_tsvector('simple'");
    expect(RAG_VERSIONING_ALTER_SQL).toContain('ADD COLUMN IF NOT EXISTS version INTEGER');
    expect(RAG_VERSIONING_ALTER_SQL).toContain('ADD COLUMN IF NOT EXISTS is_active BOOLEAN');
    expect(RAG_VERSIONING_ALTER_SQL).toContain('ADD COLUMN IF NOT EXISTS parent_doc_id TEXT');

    const migrationPath = resolve(
      __dirname,
      '../../../../infra/sql/migrations/002_rag_hnsw_versioning.sql',
    );
    const migrationSql = readFileSync(migrationPath, 'utf8');
    expect(migrationSql).toContain('idx_rag_documents_embedding_hnsw');
    expect(migrationSql).toContain('USING hnsw (embedding vector_cosine_ops)');
    expect(migrationSql).toContain('WITH (m = 16, ef_construction = 64)');
    expect(migrationSql).toContain('idx_rag_documents_fts_simple');
    expect(migrationSql).toContain('embedding_status');
    expect(migrationSql).toContain('embedding_model');
  });

  it('defaults autoSeed to false so fresh rag_vector_db starts with 0 demo documents', async () => {
    const store = createIsolatedTestStore();
    await store.ensureInitialized();
    const docs = await store.listDocuments({ includeInactive: true });
    expect(docs).toHaveLength(0);
    expect(await store.getDocumentCount()).toBe(0);
  }, 60_000);

  it('supports CRUD versioning, multi-chunk persistence, soft-delete filtering, reindex, and RRF k=60 testRetrieval on PGlite', async () => {
    const store = createIsolatedTestStore({ autoSeed: true });
    await store.ensureInitialized();

    expect(store.indexSpec).toEqual(RAG_HNSW_INDEX_SPEC);
    expect(typeof store.hnswIndexActive).toBe('boolean');

    // Initial seeded corpus should be active
    const seededList = await store.listDocuments();
    expect(seededList.length).toBeGreaterThanOrEqual(12);

    // 1. Create a new multi-chunk policy document
    const created = await store.createDocument({
      id: 'rag_doc_cashmere_vip_2026',
      title: 'Chính sách Bảo hành Cúc Ngọc Trai & Giặt Hấp Cashmere VIP 2026',
      category: 'fabric_care',
      domain: 'fabric_care',
      sourceUri: 'atelier://policies/cashmere-vip-2026',
      updatedBy: 'superadmin@atelier.vn',
      maxChunkChars: 240,
      overlapChars: 60,
      content: [
        'Hội viên VIP Platinum của TryVibe Atelier được miễn phí dịch vụ giặt hấp Cashmere bằng hơi nước lạnh 2 lần mỗi mùa đông tại xưởng chăm sóc độc quyền.',
        'Mọi áo khoác Tweed và áo sơ mi lụa gắn cúc ngọc trai Akoya đều được bảo hành thay cúc miễn phí trọn đời trong vòng 24 giờ kể từ khi tiếp nhận tại boutique.',
        'Vui lòng bảo quản áo len Cashmere trong túi vải cotton thoáng khí kèm gỗ tuyết tùng tự nhiên và không treo móc sắt để tránh bai dão cầu vai.',
      ].join('\n\n'),
    });

    expect(created.id).toBe('rag_doc_cashmere_vip_2026');
    expect(created.version).toBe(1);
    expect(created.isActive).toBe(true);
    expect(created.chunkCount).toBeGreaterThanOrEqual(2);
    expect(created.updatedBy).toBe('superadmin@atelier.vn');

    // 2. Newly created document is immediately searchable via testRetrieval (RRF k=60) & queryHybrid
    const retrievalBeforeUpdate = await store.testRetrieval(
      'Chính sách bảo hành cúc ngọc trai Akoya và giặt hấp Cashmere VIP',
      { category: 'fabric_care', limit: 5 },
    );
    expect(retrievalBeforeUpdate.status).toBe('GROUNDED');
    expect(retrievalBeforeUpdate.rrfK).toBe(DEFAULT_RRF_K);
    expect(retrievalBeforeUpdate.passages.length).toBeGreaterThan(0);
    expect(
      retrievalBeforeUpdate.passages.some(
        (p) => p.parentDocId === 'rag_doc_cashmere_vip_2026',
      ),
    ).toBe(true);
    expect(retrievalBeforeUpdate.passages[0]?.rrfScore).toBeGreaterThan(0);

    // 3. Update document -> version increments to 2 & new fact is immediately retrieved
    const updated = await store.updateDocument('rag_doc_cashmere_vip_2026', {
      title: 'Chính sách Bảo hành Cúc Ngọc Trai & Giặt Hấp Cashmere VIP v2',
      content:
        'Hội viên VIP Platinum được miễn phí giặt hấp Cashmere 4 lần mỗi mùa đông và bảo hành cúc ngọc trai Akoya siêu tốc trong 12 giờ tại boutique Hà Nội.',
      updatedBy: 'catalog_ai@atelier.vn',
    });
    expect(updated).not.toBeNull();
    expect(updated?.before.version).toBe(1);
    expect(updated?.after.version).toBe(2);
    expect(updated?.after.chunkCount).toBe(1);

    const hybridAfterUpdate = await store.queryHybrid(
      'giặt hấp Cashmere 4 lần mùa đông cúc ngọc trai 12 giờ',
    );
    expect(hybridAfterUpdate.status).toBe('GROUNDED');
    expect(hybridAfterUpdate.answer).toContain('4 lần mỗi mùa đông');

    // 4. Reindex active corpus
    const reindexed = await store.reindexDocuments({
      documentIds: ['rag_doc_cashmere_vip_2026'],
      updatedBy: 'superadmin@atelier.vn',
    });
    expect(reindexed.reindexedDocuments).toBe(1);
    expect(reindexed.reindexedChunks).toBe(1);
    expect(reindexed.embeddingDim).toBe(768);
    expect(reindexed.indexSpec).toEqual(RAG_HNSW_INDEX_SPEC);

    // 5. Soft delete -> excluded from active listing, queryHybrid, and testRetrieval
    const deleted = await store.softDeleteDocument(
      'rag_doc_cashmere_vip_2026',
      'superadmin@atelier.vn',
    );
    expect(deleted).not.toBeNull();
    expect(deleted?.deactivated).toBe(true);
    expect(deleted?.before.isActive).toBe(true);
    expect(deleted?.after.isActive).toBe(false);

    const activeList = await store.listDocuments({ includeInactive: false });
    expect(activeList.some((d) => d.id === 'rag_doc_cashmere_vip_2026')).toBe(false);

    const allList = await store.listDocuments({ includeInactive: true });
    expect(allList.some((d) => d.id === 'rag_doc_cashmere_vip_2026')).toBe(true);

    const retrievalAfterDelete = await store.testRetrieval(
      'cúc ngọc trai Akoya siêu tốc 12 giờ',
      { limit: 5 },
    );
    expect(
      retrievalAfterDelete.passages.some(
        (p) => p.parentDocId === 'rag_doc_cashmere_vip_2026',
      ),
    ).toBe(false);

    const hybridAfterDelete = await store.queryHybrid(
      'cúc ngọc trai Akoya siêu tốc 12 giờ',
    );
    expect(
      hybridAfterDelete.passages.some(
        (p) => p.sourceId.startsWith('rag_doc_cashmere_vip_2026'),
      ),
    ).toBe(false);
  }, 90_000);

  it('invokes PostgreSQL ts_rank_cd + plainto_tsquery FTS fast path when db.mode === postgres and blends lexical scores', async () => {
    const ftsSpec = buildPostgresFtsKeywordQuery('đổi size RMA 14 ngày', {
      topK: 5,
      categoryFilter: 'policy_rma',
      excludeInternalSop: true,
    });
    expect(ftsSpec.candidateLimit).toBe(24);
    expect(ftsSpec.sql).toContain('ts_rank_cd(');
    expect(ftsSpec.sql).toContain("plainto_tsquery('simple', $1)");
    expect(ftsSpec.sql).toContain(
      "to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(content, ''))",
    );
    expect(ftsSpec.sql).toContain(`category = $2`);
    expect(ftsSpec.sql).toContain(`domain <> 'operations_sop'`);
    expect(ftsSpec.params).toEqual(['đổi size RMA 14 ngày', 'policy_rma', 24]);

    const querySpy = vi.fn().mockResolvedValueOnce({
      rows: [
        {
          id: 'rag_doc_01_rma_size_exchange',
          parent_doc_id: 'rag_doc_01_rma_size_exchange',
          chunk_index: 0,
          domain: 'policy_rma',
          category: 'policy_rma',
          title: 'Chính sách Đổi Size RMA 2 chiều miễn phí trong 7–14 ngày',
          content: 'Hỗ trợ đổi size RMA miễn phí trong 7–14 ngày kể từ ngày nhận hàng.',
          source_uri: 'atelier://policies/rma-size-exchange-v1',
          version: 1,
          embedding_model: 'nomic-embed-text',
          metadata_jsonb: { keywords: ['doi size', 'rma', '7-14 ngay'] },
          fts_rank: 0.42,
        },
        {
          id: 'rag_doc_12_combo_payment_delivery',
          parent_doc_id: 'rag_doc_12_combo_payment_delivery',
          chunk_index: 0,
          domain: 'storefront_service',
          category: 'storefront_service',
          title: 'Thanh toán VietQR & Giao hàng Hỏa tốc',
          content: 'Thanh toán qua VietQR giữ tồn kho 15 phút.',
          source_uri: 'atelier://service/combo-vietqr-delivery-v1',
          version: 1,
          embedding_model: 'nomic-embed-text',
          metadata_jsonb: { keywords: ['vietqr'] },
          fts_rank: 0.05,
        },
      ],
      rowCount: 2,
    });

    const mockPgClient: AtelierDbClient = {
      mode: 'postgres',
      dbName: 'rag_vector_db',
      query: querySpy as AtelierDbClient['query'],
      exec: vi.fn().mockResolvedValue(undefined),
      transaction: vi.fn() as AtelierDbClient['transaction'],
      close: vi.fn().mockResolvedValue(undefined),
    };

    const store = new PgVectorRagStore({
      dbClient: mockPgClient,
      ftsIndexActive: true,
      embeddingClient: new OllamaEmbeddingClient({ offlineMode: true, dimension: 768 }),
    });

    const hits = await store.searchKeyword('đổi size RMA 14 ngày', { topK: 5 });

    expect(querySpy).toHaveBeenCalledTimes(1);
    const [executedSql, executedParams] = querySpy.mock.calls[0] as [string, unknown[]];
    expect(executedSql).toContain('ts_rank_cd');
    expect(executedSql).toContain("plainto_tsquery('simple', $1)");
    expect(executedParams).toEqual(['đổi size RMA 14 ngày', 24]);

    expect(hits.length).toBe(2);
    expect(hits[0]?.sourceId).toBe('rag_doc_01_rma_size_exchange');
    expect(hits[0]?.metadata?.provider).toBe('pg-fts-ts-rank-cd');
    expect(hits[0]?.metadata?.ftsRank).toBe(0.42);
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);
  });

  it('falls back to Vietnamese-folded lexical scorer when PG FTS returns 0 rows, throws, or runs on PGlite', async () => {
    // 1. PG mode with 0 rows from plainto_tsquery (e.g. unaccented Vietnamese query vs accented corpus)
    const fallbackRow = {
      id: 'rag_doc_01_rma_size_exchange',
      parent_doc_id: 'rag_doc_01_rma_size_exchange',
      chunk_index: 0,
      domain: 'policy_rma',
      category: 'policy_rma',
      title: 'Chính sách Đổi Size RMA 2 chiều miễn phí trong 7–14 ngày',
      content: 'Hỗ trợ đổi size RMA miễn phí trong 7–14 ngày kể từ ngày nhận hàng.',
      source_uri: 'atelier://policies/rma-size-exchange-v1',
      version: 1,
      embedding_model: 'nomic-embed-text',
      metadata_jsonb: { keywords: ['doi size', 'rma'] },
    };
    const emptyFtsQuerySpy = vi
      .fn()
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [fallbackRow], rowCount: 1 });

    const mockPgEmptyClient: AtelierDbClient = {
      mode: 'postgres',
      dbName: 'rag_vector_db',
      query: emptyFtsQuerySpy as AtelierDbClient['query'],
      exec: vi.fn().mockResolvedValue(undefined),
      transaction: vi.fn() as AtelierDbClient['transaction'],
      close: vi.fn().mockResolvedValue(undefined),
    };

    const pgEmptyStore = new PgVectorRagStore({
      dbClient: mockPgEmptyClient,
      ftsIndexActive: true,
      embeddingClient: new OllamaEmbeddingClient({ offlineMode: true, dimension: 768 }),
    });

    const unaccentedHits = await pgEmptyStore.searchKeyword('chinh sach doi size rma', { topK: 5 });
    expect(emptyFtsQuerySpy).toHaveBeenCalledTimes(2);
    expect((emptyFtsQuerySpy.mock.calls[0] as [string])[0]).toContain('ts_rank_cd');
    expect((emptyFtsQuerySpy.mock.calls[1] as [string])[0]).not.toContain('ts_rank_cd');
    expect(unaccentedHits).toHaveLength(1);
    expect(unaccentedHits[0]?.sourceId).toBe('rag_doc_01_rma_size_exchange');
    expect(unaccentedHits[0]?.metadata?.provider).toBe('rag-lexical-keyword');

    // 2. PG mode where FTS query throws -> falls back cleanly
    const throwingFtsSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error('fts syntax unavailable'))
      .mockResolvedValueOnce({ rows: [fallbackRow], rowCount: 1 });

    const mockPgErrorClient: AtelierDbClient = {
      mode: 'postgres',
      dbName: 'rag_vector_db',
      query: throwingFtsSpy as AtelierDbClient['query'],
      exec: vi.fn().mockResolvedValue(undefined),
      transaction: vi.fn() as AtelierDbClient['transaction'],
      close: vi.fn().mockResolvedValue(undefined),
    };

    const pgErrorStore = new PgVectorRagStore({
      dbClient: mockPgErrorClient,
      ftsIndexActive: true,
      embeddingClient: new OllamaEmbeddingClient({ offlineMode: true, dimension: 768 }),
    });
    const recoveredHits = await pgErrorStore.searchKeyword('doi size rma', { topK: 5 });
    expect(throwingFtsSpy).toHaveBeenCalledTimes(2);
    expect(recoveredHits).toHaveLength(1);
    expect(recoveredHits[0]?.metadata?.provider).toBe('rag-lexical-keyword');

    // 3. Real PGlite mode: never invokes PG ts_rank_cd fast path and resolves Vietnamese-folded hits
    const pgliteStore = createIsolatedTestStore({ autoSeed: true });
    await pgliteStore.ensureInitialized();
    expect(pgliteStore.getMode()).toBe('pglite');
    const pgliteHits = await pgliteStore.searchKeyword('thanh toan vietqr 15 phut', { topK: 3 });
    expect(pgliteHits.length).toBeGreaterThanOrEqual(1);
    expect(pgliteHits[0]?.sourceId).toBe('rag_doc_12_combo_payment_delivery');
    expect(pgliteHits[0]?.metadata?.provider).toBe('rag-lexical-keyword');
  }, 60_000);
});
