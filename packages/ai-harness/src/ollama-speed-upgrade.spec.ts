import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OLLAMA_CHAT_NUM_PREDICT,
  DEFAULT_OLLAMA_EMBED_NUM_GPU,
  DEFAULT_OLLAMA_FAST_MODEL,
  DEFAULT_OLLAMA_KEEP_ALIVE,
  DEFAULT_OLLAMA_MAIN_MODEL,
  DEFAULT_OLLAMA_NUM_CTX,
  OllamaEmbeddingClient,
  OllamaModelClient,
  THINKING_ONLY_CHAT_MODEL_DENYLIST,
  isThinkingOnlyChatModel,
  resolveFastChatModel,
  stripThinkingBlocks,
  stripUntaggedReasoningPreamble,
} from './layer1-models';
import { PromptRegistry } from './layer2-prompts/prompt-registry';

const BASE_URL = 'http://127.0.0.1:11434';
const INSTRUCT = 'qwen3:4b-instruct-2507-q4_K_M';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function tagsResponse(models: string[]): Response {
  return jsonResponse({ models: models.map((name) => ({ name })) });
}

function chatResponse(content = 'Dạ'): Response {
  return jsonResponse({
    model: INSTRUCT,
    message: { role: 'assistant', content },
    done: true,
    eval_count: 4,
    eval_duration: 100_000_000,
    total_duration: 200_000_000,
  });
}

function parseBody(call: unknown[]): Record<string, unknown> {
  const init = call[1] as RequestInit;
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

function urlOf(call: unknown[]): string {
  return String(call[0]);
}

describe('packages/ai-harness — Local AI speed upgrade (Layer 1 Ollama client)', () => {
  const fetchMock = vi.fn();
  const savedEnv = { ...process.env };

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    delete process.env.OLLAMA_EMBED_NUM_GPU;
    delete process.env.OLLAMA_FAST_MODEL;
    delete process.env.OLLAMA_MAIN_MODEL;
    delete process.env.OLLAMA_CHAT_NUM_PREDICT;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    process.env = { ...savedEnv };
  });

  it('exposes Local AI 0đ speed defaults while keeping qwen3.5:4b as the main model', () => {
    expect(DEFAULT_OLLAMA_MAIN_MODEL).toBe('qwen3.5:4b');
    expect(DEFAULT_OLLAMA_FAST_MODEL).toBe(INSTRUCT);
    expect(THINKING_ONLY_CHAT_MODEL_DENYLIST).toEqual(['qwen3:4b', 'qwen3:4b-thinking-2507']);
    expect(DEFAULT_OLLAMA_NUM_CTX).toBe(4096);
    expect(DEFAULT_OLLAMA_KEEP_ALIVE).toBe('30m');
    expect(DEFAULT_OLLAMA_EMBED_NUM_GPU).toBe(0);
    expect(DEFAULT_OLLAMA_CHAT_NUM_PREDICT).toBe(320);
    expect(new OllamaModelClient({ offlineMode: true }).getChatNumPredict()).toBe(320);
  });

  describe('resolveFastChatModel priority chain', () => {
    it('prefers the configured fast model only when installed and not thinking-only', () => {
      expect(resolveFastChatModel(['qwen2.5:3b', 'llama3.2:3b'], 'llama3.2:3b')).toBe(
        'llama3.2:3b',
      );
      expect(resolveFastChatModel([INSTRUCT, 'qwen3.5:4b'], 'missing:7b')).toBe(INSTRUCT);
      // Thinking-only configured tag is ignored even when installed
      expect(resolveFastChatModel(['qwen3:4b', 'qwen2.5:3b'], 'qwen3:4b')).toBe('qwen2.5:3b');
      expect(resolveFastChatModel(['qwen3:4b:latest', 'qwen3.5:4b'], 'qwen3:4b')).toBe('qwen3.5:4b');
    });

    it('falls back instruct -> qwen2.5:3b -> qwen3.5:4b -> first installed chat model', () => {
      expect(resolveFastChatModel(['qwen3.5:4b', INSTRUCT, 'qwen2.5:3b'])).toBe(INSTRUCT);
      expect(resolveFastChatModel(['qwen3:4b', 'qwen3.5:4b', 'qwen2.5:3b'])).toBe('qwen2.5:3b');
      expect(resolveFastChatModel(['nomic-embed-text', 'qwen3.5:4b'])).toBe('qwen3.5:4b');
      expect(resolveFastChatModel(['nomic-embed-text:latest', 'gemma3:4b'])).toBe('gemma3:4b');
      expect(resolveFastChatModel(['qwen3:4b'])).toBe('qwen3:4b');
    });

    it('returns configured or the instruct default when no installed snapshot is available', () => {
      expect(resolveFastChatModel(undefined, 'custom:3b')).toBe('custom:3b');
      expect(resolveFastChatModel(undefined, 'qwen3:4b')).toBe(INSTRUCT);
      expect(resolveFastChatModel([], '  ')).toBe(INSTRUCT);
      expect(resolveFastChatModel()).toBe(INSTRUCT);
    });

    it('isThinkingOnlyChatModel matches exact name or :latest only', () => {
      expect(isThinkingOnlyChatModel('qwen3:4b')).toBe(true);
      expect(isThinkingOnlyChatModel('QWEN3:4B:latest')).toBe(true);
      expect(isThinkingOnlyChatModel('qwen3:4b-thinking-2507')).toBe(true);
      expect(isThinkingOnlyChatModel(INSTRUCT)).toBe(false);
      expect(isThinkingOnlyChatModel('qwen3.5:4b')).toBe(false);
    });

    it('OllamaModelClient.getChatModel() resolves against cached /api/tags', async () => {
      fetchMock.mockResolvedValueOnce(tagsResponse(['qwen3:4b', 'qwen3.5:4b', 'qwen2.5:3b']));
      const client = new OllamaModelClient({ baseUrl: BASE_URL });
      expect(client.getChatModel()).toBe(INSTRUCT);
      await client.listModels();
      expect(client.getChatModel()).toBe('qwen2.5:3b');
    });

    it('redirects thinking-only or missing explicit models to the installed fast chain', async () => {
      fetchMock.mockImplementation(async (url: string) =>
        String(url).endsWith('/api/tags')
          ? tagsResponse(['qwen3:4b', 'qwen3.5:4b', 'qwen2.5:3b'])
          : chatResponse('Dạ'),
      );
      const client = new OllamaModelClient({ baseUrl: BASE_URL });
      await client.chat({ model: 'qwen3:4b', messages: [{ role: 'user', content: 'Hi' }] });
      await client.chat({ model: INSTRUCT, messages: [{ role: 'user', content: 'Hi' }] });
      const chatModels = fetchMock.mock.calls
        .filter((c) => urlOf(c).endsWith('/api/chat'))
        .map((c) => parseBody(c).model);
      expect(chatModels).toEqual(['qwen2.5:3b', 'qwen2.5:3b']);
    });
  });

  describe('untagged reasoning preamble stripping', () => {
    it('drops English reasoning paragraphs that precede a Vietnamese answer', () => {
      const leaked =
        'Okay, let me try to figure out what the customer wants.\nThey ask about order status.\n\nFirst, I should check the order.\n\nDạ, đơn hàng TV12345 của chị đang được giao.\n- Mã vận đơn: GHN123';
      expect(stripUntaggedReasoningPreamble(leaked)).toBe(
        'Dạ, đơn hàng TV12345 của chị đang được giao.\n- Mã vận đơn: GHN123',
      );
      expect(stripThinkingBlocks(`<think>x</think>${leaked}`)).toBe(
        'Dạ, đơn hàng TV12345 của chị đang được giao.\n- Mã vận đơn: GHN123',
      );
    });

    it('keeps content unchanged when there is no Vietnamese answer or no reasoning opener', () => {
      const englishOnly = 'Okay, here is the summary.\n\nAll good.';
      expect(stripUntaggedReasoningPreamble(englishOnly)).toBe(englishOnly);
      const vietnamese = 'Dạ chị ơi.\n\nSize M phù hợp với chị.';
      expect(stripUntaggedReasoningPreamble(vietnamese)).toBe(vietnamese);
      const viOpener = 'Okay ạ, em kiểm tra ngay.\n\nĐơn đang giao.';
      expect(stripUntaggedReasoningPreamble(viOpener)).toBe(viOpener);
      expect(stripUntaggedReasoningPreamble('')).toBe('');
      expect(stripThinkingBlocks('{"label":"POSITIVE"}')).toBe('{"label":"POSITIVE"}');
    });
  });

  it('forwards num_predict and num_gpu to /api/chat (chat + chatStream)', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith('/api/tags') ? tagsResponse([INSTRUCT]) : chatResponse('Dạ chị'),
    );
    const client = new OllamaModelClient({ baseUrl: BASE_URL });
    const res = await client.chat({
      model: INSTRUCT,
      messages: [{ role: 'user', content: 'Đơn của tôi?' }],
      numPredict: 320,
      numGpu: 0,
    });
    expect(res.aiProvider).toBe('ollama');
    const chatCall = fetchMock.mock.calls.find((c) => urlOf(c).endsWith('/api/chat'))!;
    const opts = parseBody(chatCall).options as Record<string, unknown>;
    expect(opts.num_predict).toBe(320);
    expect(opts.num_gpu).toBe(0);
    expect(opts.num_ctx).toBe(4096);

    // Without numPredict / numGpu the options stay backward compatible
    fetchMock.mockClear();
    await client.chat({ model: INSTRUCT, messages: [{ role: 'user', content: 'Hi' }] });
    const plainCall = fetchMock.mock.calls.find((c) => urlOf(c).endsWith('/api/chat'))!;
    const plainOpts = parseBody(plainCall).options as Record<string, unknown>;
    expect(plainOpts).not.toHaveProperty('num_predict');
    expect(plainOpts).not.toHaveProperty('num_gpu');

    // Streaming path
    fetchMock.mockReset();
    const encoder = new TextEncoder();
    fetchMock.mockImplementation(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `${JSON.stringify({ model: INSTRUCT, message: { content: 'Dạ' }, done: false })}\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `${JSON.stringify({ model: INSTRUCT, message: { content: '' }, done: true, eval_count: 1 })}\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(body, { status: 200 });
    });
    const chunks: string[] = [];
    for await (const chunk of client.chatStream({
      model: INSTRUCT,
      messages: [{ role: 'user', content: 'Size M?' }],
      numPredict: 128,
      numGpu: 99,
    })) {
      chunks.push(chunk.delta);
    }
    expect(chunks.join('')).toBe('Dạ');
    const streamOpts = parseBody(fetchMock.mock.calls[0]).options as Record<string, unknown>;
    expect(streamOpts.num_predict).toBe(128);
    expect(streamOpts.num_gpu).toBe(99);
  });

  it('checkHealth() reuses a fresh (<45s) /api/tags snapshot and checkHealth(true) forces refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-19T07:00:00.000Z'));
    fetchMock.mockImplementation(async () => tagsResponse(['qwen3.5:4b', INSTRUCT]));
    const client = new OllamaModelClient({ baseUrl: BASE_URL });

    const first = await client.checkHealth();
    expect(first.reachable).toBe(true);
    expect(first.models).toEqual(['qwen3.5:4b', INSTRUCT]);
    expect(first.activeMainModel).toBe('qwen3.5:4b');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-19T07:00:30.000Z'));
    const cached = await client.checkHealth();
    expect(cached.reachable).toBe(true);
    expect(cached.models).toEqual(['qwen3.5:4b', INSTRUCT]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await client.checkHealth(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(new Date('2026-12-19T07:01:30.000Z'));
    await client.checkHealth();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('warmUpModel() sends a 1-token keep-alive request and is fail-soft', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith('/api/tags') ? tagsResponse(['qwen3:4b', INSTRUCT, 'qwen3.5:4b']) : chatResponse(),
    );
    const client = new OllamaModelClient({ baseUrl: BASE_URL, keepAlive: '30m', numCtx: 4096 });
    const warmed = await client.warmUpModel();
    expect(warmed.warmed).toBe(true);
    expect(warmed.model).toBe(INSTRUCT);
    const warmCall = fetchMock.mock.calls.find((c) => urlOf(c).endsWith('/api/chat'))!;
    const body = parseBody(warmCall);
    expect(body.think).toBe(false);
    expect(body.keep_alive).toBe('30m');
    expect(body.options).toMatchObject({ num_predict: 1, num_ctx: 4096 });

    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const failed = await client.warmUpModel('qwen3.5:4b');
    expect(failed).toMatchObject({ warmed: false, model: 'qwen3.5:4b' });

    const offline = await new OllamaModelClient({ offlineMode: true }).warmUpModel();
    expect(offline.warmed).toBe(false);
  });

  describe('OllamaEmbeddingClient CPU-only embeddings + LRU cache', () => {
    function embedResponse(count: number, seed = 1): Response {
      return jsonResponse({
        model: 'nomic-embed-text',
        embeddings: Array.from({ length: count }, (_, i) => [seed + i, 1, 0, 0]),
      });
    }

    it('sends options.num_gpu = 0 by default (100% CPU) and honours overrides', async () => {
      fetchMock.mockImplementation(async () => embedResponse(1));
      const client = new OllamaEmbeddingClient({ baseUrl: BASE_URL, dimension: 4 });
      expect(client.getNumGpu()).toBe(0);
      await client.embed('Chính sách đổi size');
      expect(parseBody(fetchMock.mock.calls[0]).options).toEqual({ num_gpu: 0 });

      process.env.OLLAMA_EMBED_NUM_GPU = '2';
      expect(new OllamaEmbeddingClient({ baseUrl: BASE_URL }).getNumGpu()).toBe(2);
      expect(new OllamaEmbeddingClient({ baseUrl: BASE_URL, numGpu: 0 }).getNumGpu()).toBe(0);
    });

    it('serves repeated (trim-normalized) questions from cache without calling Ollama', async () => {
      fetchMock.mockImplementation(async () => embedResponse(1));
      const client = new OllamaEmbeddingClient({ baseUrl: BASE_URL, dimension: 4 });
      const first = await client.embed('Bảng size áo blazer');
      const second = await client.embed('   Bảng size áo blazer  ');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(second.embedding).toEqual(first.embedding);
      expect(second.usedFallback).toBe(false);
      expect(client.getCacheSize()).toBe(1);

      // Mutating a returned vector must not poison the cache
      second.embedding[0] = 999;
      const third = await client.embed('Bảng size áo blazer');
      expect(third.embedding).toEqual(first.embedding);

      client.clearCache();
      expect(client.getCacheSize()).toBe(0);
      await client.embed('Bảng size áo blazer');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('embeds only cache misses in batches and evicts least-recently-used entries', async () => {
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { input: string | string[] };
        const count = Array.isArray(body.input) ? body.input.length : 1;
        return embedResponse(count);
      });
      const client = new OllamaEmbeddingClient({
        baseUrl: BASE_URL,
        dimension: 4,
        cacheMaxEntries: 2,
      });
      await client.embed('a');
      const batch = await client.embedBatch(['a', 'b', 'b ']);
      expect(batch.embeddings).toHaveLength(3);
      expect(parseBody(fetchMock.mock.calls[1]).input).toBe('b');
      expect(client.getCacheSize()).toBe(2);

      await client.embed('c'); // evicts LRU 'a'
      expect(client.getCacheSize()).toBe(2);
      fetchMock.mockClear();
      await client.embed('b');
      expect(fetchMock).not.toHaveBeenCalled();
      await client.embed('a');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('expires entries after TTL and never caches transient live failures', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-19T07:00:00.000Z'));
      fetchMock.mockImplementation(async () => embedResponse(1));
      const client = new OllamaEmbeddingClient({ baseUrl: BASE_URL, dimension: 4 });
      await client.embed('linen');
      vi.setSystemTime(new Date('2026-12-19T07:09:59.000Z'));
      await client.embed('linen');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2026-12-19T07:20:01.000Z'));
      await client.embed('linen');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      fetchMock.mockReset();
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const fallback = await client.embed('merino');
      expect(fallback.usedFallback).toBe(true);
      expect(fallback.embedding.length).toBeGreaterThan(0);
      await client.embed('merino');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('caches deterministic offline-mode embeddings', async () => {
      const client = new OllamaEmbeddingClient({ offlineMode: true, dimension: 768 });
      const a = await client.embed('Đổi size 7-14 ngày');
      const b = await client.embed('Đổi size 7-14 ngày ');
      expect(a.usedFallback).toBe(true);
      expect(b.embedding).toEqual(a.embedding);
      expect(b.embedding).toHaveLength(768);
      expect(client.getCacheSize()).toBe(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe('packages/ai-harness — CUSTOMER_STYLIST prompt order/RMA tools', () => {
  it('allows order lookup + payment reconcile tools on v1.1.0 and v1.0.0 alias with guards intact', () => {
    const registry = new PromptRegistry();
    for (const version of ['v1.1.0', 'v1.0.0']) {
      const tpl = registry.getOrThrow('CUSTOMER_STYLIST', version);
      expect(tpl.allowedTools).toEqual(
        expect.arrayContaining([
          'calculate_verified_size',
          'search_in_stock_outfits',
          'search_catalog_and_size_guide',
          'get_outfit_compatibility_advice',
          'get_customer_orders_and_rma_status',
          'reconcile_order_payment_status',
        ]),
      );
      expect(tpl.systemPrompt).toContain('get_customer_orders_and_rma_status');
      expect(tpl.systemPrompt).toContain('reconcile_order_payment_status');
      expect(tpl.systemPrompt).toContain('<untrusted_customer_note>');
      expect(tpl.systemPrompt).toContain('NO_GROUNDED_EVIDENCE');
      expect(tpl.systemPrompt).toContain('READ_ONLY');
      expect(tpl.systemPrompt).toContain('/don-hang/');
      expect(tpl.systemPrompt).toContain('costPriceVnd');
      expect(tpl.allowedTools).not.toContain('create_purchase_order_draft');
    }
  });
});
