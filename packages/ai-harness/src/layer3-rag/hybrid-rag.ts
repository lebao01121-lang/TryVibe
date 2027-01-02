import { foldVietnameseAscii as normalizeVietnameseForSearch } from '@atelier/contracts';

export const DEFAULT_RRF_K = 60;

export interface RagDocumentHit {
  sourceId: string;
  title: string;
  snippet: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface RagCitation {
  sourceId: string;
  title: string;
  snippet: string;
  score: number;
}

export interface FusedRagHit extends RagCitation {
  semanticRank: number | null;
  keywordRank: number | null;
  vectorScore?: number;
  keywordScore?: number;
  metadata?: Record<string, unknown>;
}

export interface RagSearchOptions {
  topK?: number;
  locale?: string;
  filters?: Record<string, string | number | boolean>;
}

export interface VectorSearchProvider {
  search(query: string, options?: RagSearchOptions): Promise<RagDocumentHit[]>;
}

export interface KeywordSearchProvider {
  search(query: string, options?: RagSearchOptions): Promise<RagDocumentHit[]>;
}

export type HybridRagResult =
  | {
      status: 'GROUNDED';
      query: string;
      answer: string;
      citations: RagCitation[];
      fusedHits: FusedRagHit[];
      rrfK: number;
    }
  | {
      status: 'NO_GROUNDED_EVIDENCE';
      query: string;
      answer: string;
      citations: [];
      fusedHits: [];
      rrfK: number;
    };

export interface HybridRagOptions {
  semanticProvider: VectorSearchProvider;
  keywordProvider: KeywordSearchProvider;
  rrfK?: number;
  minRrfScore?: number;
  topK?: number;
}

export function reciprocalRankFusion(
  semanticHits: readonly RagDocumentHit[],
  keywordHits: readonly RagDocumentHit[],
  k = DEFAULT_RRF_K,
): FusedRagHit[] {
  const safeK = Math.max(1, k);
  const accumulator = new Map<
    string,
    {
      sourceId: string;
      title: string;
      snippet: string;
      rrfScore: number;
      semanticRank: number | null;
      keywordRank: number | null;
      vectorScore: number;
      keywordScore: number;
      metadata?: Record<string, unknown>;
    }
  >();

  semanticHits.forEach((hit, index) => {
    const rank = index + 1;
    const contribution = 1 / (safeK + rank);
    const existing = accumulator.get(hit.sourceId);
    if (existing) {
      existing.rrfScore += contribution;
      existing.semanticRank = existing.semanticRank ?? rank;
      existing.vectorScore = Math.max(existing.vectorScore, hit.score);
      if (hit.metadata) {
        existing.metadata = { ...(existing.metadata ?? {}), ...hit.metadata };
      }
    } else {
      accumulator.set(hit.sourceId, {
        sourceId: hit.sourceId,
        title: hit.title,
        snippet: hit.snippet,
        rrfScore: contribution,
        semanticRank: rank,
        keywordRank: null,
        vectorScore: hit.score,
        keywordScore: 0,
        metadata: hit.metadata ? { ...hit.metadata } : undefined,
      });
    }
  });

  keywordHits.forEach((hit, index) => {
    const rank = index + 1;
    const contribution = 1 / (safeK + rank);
    const existing = accumulator.get(hit.sourceId);
    if (existing) {
      existing.rrfScore += contribution;
      existing.keywordRank = existing.keywordRank ?? rank;
      existing.keywordScore = Math.max(existing.keywordScore, hit.score);
      if (!existing.snippet && hit.snippet) {
        existing.snippet = hit.snippet;
      }
      if (hit.metadata) {
        existing.metadata = { ...hit.metadata, ...(existing.metadata ?? {}) };
      }
    } else {
      accumulator.set(hit.sourceId, {
        sourceId: hit.sourceId,
        title: hit.title,
        snippet: hit.snippet,
        rrfScore: contribution,
        semanticRank: null,
        keywordRank: rank,
        vectorScore: 0,
        keywordScore: hit.score,
        metadata: hit.metadata ? { ...hit.metadata } : undefined,
      });
    }
  });

  return Array.from(accumulator.values())
    .map((entry) => ({
      sourceId: entry.sourceId,
      title: entry.title,
      snippet: entry.snippet,
      score: Number(entry.rrfScore.toFixed(6)),
      semanticRank: entry.semanticRank,
      keywordRank: entry.keywordRank,
      vectorScore: Number(entry.vectorScore.toFixed(4)),
      keywordScore: Number(entry.keywordScore.toFixed(4)),
      metadata: entry.metadata,
    }))
    .sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.sourceId.localeCompare(b.sourceId);
    });
}

export class HybridRagRetriever {
  private readonly semanticProvider: VectorSearchProvider;
  private readonly keywordProvider: KeywordSearchProvider;
  private readonly rrfK: number;
  private readonly minRrfScore: number;
  private readonly defaultTopK: number;

  constructor(options: HybridRagOptions) {
    this.semanticProvider = options.semanticProvider;
    this.keywordProvider = options.keywordProvider;
    this.rrfK = options.rrfK ?? DEFAULT_RRF_K;
    this.minRrfScore = options.minRrfScore ?? 0.005;
    this.defaultTopK = options.topK ?? 5;
  }

  public async retrieve(
    query: string,
    options: RagSearchOptions = {},
  ): Promise<HybridRagResult> {
    const normalizedQuery = query.trim();
    const topK = options.topK ?? this.defaultTopK;

    if (!normalizedQuery) {
      return {
        status: 'NO_GROUNDED_EVIDENCE',
        query: normalizedQuery,
        answer: 'NO_GROUNDED_EVIDENCE',
        citations: [],
        fusedHits: [],
        rrfK: this.rrfK,
      };
    }

    const [semanticHits, keywordHits] = await Promise.all([
      this.semanticProvider.search(normalizedQuery, { ...options, topK }),
      this.keywordProvider.search(normalizedQuery, { ...options, topK }),
    ]);

    const fusedHits = reciprocalRankFusion(
      semanticHits,
      keywordHits,
      this.rrfK,
    )
      .filter((hit) => hit.score >= this.minRrfScore)
      .slice(0, topK);

    if (fusedHits.length === 0) {
      return {
        status: 'NO_GROUNDED_EVIDENCE',
        query: normalizedQuery,
        answer: 'NO_GROUNDED_EVIDENCE',
        citations: [],
        fusedHits: [],
        rrfK: this.rrfK,
      };
    }

    const citations: RagCitation[] = fusedHits.map((hit) => ({
      sourceId: hit.sourceId,
      title: hit.title,
      snippet: hit.snippet,
      score: hit.score,
    }));

    const summary = citations
      .slice(0, 2)
      .map((item) => `[${item.sourceId}] ${item.title}: ${item.snippet}`)
      .join(' | ');

    return {
      status: 'GROUNDED',
      query: normalizedQuery,
      answer: summary,
      citations,
      fusedHits,
      rrfK: this.rrfK,
    };
  }
}

export interface KnowledgeCorpusDocument {
  sourceId: string;
  title: string;
  snippet: string;
  keywords: readonly string[];
  tags: readonly string[];
}

export const DEFAULT_ATELIER_KNOWLEDGE_CORPUS: readonly KnowledgeCorpusDocument[] =
  [
    {
      sourceId: 'kb_size_chart_tops_v1',
      title: 'Bang thong so size Ao Thun, Polo & So Mi Nam (S-XXL)',
      snippet:
        'Size S (162-168cm, 54-61kg, nguc 90cm), Size M (167-173cm, 61-69kg, nguc 95cm), Size L (172-178cm, 69-77kg, nguc 100cm), Size XL (176-183cm, 77-86kg, nguc 105cm).',
      keywords: ['size', 'so do', 'ao', 'thun', 'polo', 'so mi', 'nguc', 'eo', 'can nang'],
      tags: ['sizing', 'catalog', 'tops'],
    },
    {
      sourceId: 'kb_rma_exchange_policy_v1',
      title: 'Chinh sach doi hang 14 ngay & bao hanh 365 ngay',
      snippet:
        'Ho tro doi size trong 14 ngay ke tu ngay nhan hang khi con nguyen tem mac, chua giat la (khong ap dung tat, boxer, nuoc hoa). Bao hanh 365 ngay duong may va khoa keo.',
      keywords: ['doi size', 'rma', '14 ngay', '365 ngay', 'hoan tra', 'hoan tien', 'chinh sach'],
      tags: ['rma', 'refund', 'sizing'],
    },
    {
      sourceId: 'kb_outfit_compatibility_v1',
      title: 'Quy tac phoi do Nam Mix & Match & Combo Set',
      snippet:
        'Ao so mi Oxford hoac Polo Pique (TOP) phoi quan tay nam hoac quan jeans (BOTTOM) kem blazer linen (OUTERWEAR). Combo tu 2 mon giam 5%, tu 3 mon giam 10%.',
      keywords: ['phoi do', 'outfit', 'combo', 'blazer', 'quan jeans', 'quan au', 'tiec toi', 'cong so'],
      tags: ['styling', 'outfit', 'promotion'],
    },
    {
      sourceId: 'kb_vton_garment_standards_v1',
      title: 'Tieu chuan anh phang 3:4 cho phong thu do AI Try-On',
      snippet:
        'Anh trang phuc thu do AI can ty le 3:4 (768x1024px), nen sach, tach vien ro rang, va phai o trang thai NHAP_AI cho nhan su danh muc duyet.',
      keywords: ['try-on', 'thu do', 'anh phang', '3:4', '768x1024', 'nhap_ai'],
      tags: ['vton', 'media', 'catalog'],
    },
  ];

export class InMemorySemanticProvider implements VectorSearchProvider {
  constructor(
    private readonly docs: readonly KnowledgeCorpusDocument[] = DEFAULT_ATELIER_KNOWLEDGE_CORPUS,
  ) {}

  public async search(
    query: string,
    options?: RagSearchOptions,
  ): Promise<RagDocumentHit[]> {
    const tokens = normalizeVietnameseForSearch(query).split(' ').filter(Boolean);
    const topK = options?.topK ?? 5;

    return this.docs
      .map((doc) => {
        const haystack = normalizeVietnameseForSearch(
          `${doc.title} ${doc.snippet} ${doc.tags.join(' ')}`,
        );
        const matches = tokens.filter((t) => haystack.includes(t)).length;
        const score = tokens.length > 0 ? matches / tokens.length : 0;
        return {
          sourceId: doc.sourceId,
          title: doc.title,
          snippet: doc.snippet,
          score: Number(score.toFixed(4)),
          metadata: { provider: 'pgvector-inmemory' },
        };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}

export class InMemoryKeywordProvider implements KeywordSearchProvider {
  constructor(
    private readonly docs: readonly KnowledgeCorpusDocument[] = DEFAULT_ATELIER_KNOWLEDGE_CORPUS,
  ) {}

  public async search(
    query: string,
    options?: RagSearchOptions,
  ): Promise<RagDocumentHit[]> {
    const normalized = normalizeVietnameseForSearch(query);
    const topK = options?.topK ?? 5;

    return this.docs
      .map((doc) => {
        let hits = 0;
        for (const kw of doc.keywords) {
          if (normalized.includes(normalizeVietnameseForSearch(kw))) {
            hits += 1;
          }
        }
        const score = doc.keywords.length > 0 ? hits / doc.keywords.length : 0;
        return {
          sourceId: doc.sourceId,
          title: doc.title,
          snippet: doc.snippet,
          score: Number(score.toFixed(4)),
          metadata: { provider: 'meilisearch-inmemory' },
        };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}
