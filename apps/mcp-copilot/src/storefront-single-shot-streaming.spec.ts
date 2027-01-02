import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiSecurityHarness,
  OllamaEmbeddingClient,
  OllamaModelClient,
  type OllamaChatRequest,
  type OllamaStreamChunk,
} from '@atelier/ai-harness';
import {
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatStreamEventPayloadSchema,
  ChatTypingEventPayloadSchema,
  Role,
  type InternalChatRealtimeEvent,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { BffPassThroughClient } from './bff-client.js';
import { loadConfig } from './config.js';
import {
  RuleBasedMcpOrchestrator,
  STOREFRONT_HISTORY_MAX_MESSAGES,
  STOREFRONT_SINGLE_SHOT_TIMEOUT_MS,
} from './orchestrator.js';
import { CopilotRagService } from './rag-service.js';
import { RedisSemanticCache } from './redis-cache.js';
import { createMcpCopilotServer } from './server.js';
import {
  createLiveToolExecutors,
  registerAtelierMcpTools,
  type LiveToolExecutors,
} from './tools.js';

const isolatedTempDirs: string[] = [];
const openRagServices: CopilotRagService[] = [];
const previousEphemeralEnv = process.env.MCP_EPHEMERAL_TEST;
process.env.MCP_EPHEMERAL_TEST = '1';

function createIsolatedRagDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tryvibe-sf-stream-spec-'));
  isolatedTempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openRagServices.length > 0) {
    const svc = openRagServices.pop();
    if (svc) {
      await svc.close().catch(() => undefined);
    }
  }
});

afterAll(() => {
  if (previousEphemeralEnv === undefined) {
    delete process.env.MCP_EPHEMERAL_TEST;
  } else {
    process.env.MCP_EPHEMERAL_TEST = previousEphemeralEnv;
  }
  while (isolatedTempDirs.length > 0) {
    const dir = isolatedTempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTestConfig(
  overrides: Record<string, string> = {},
  options?: { persistentTempPglite?: boolean },
) {
  const isolatedDir = options?.persistentTempPglite ? createIsolatedRagDir() : '';
  const cfg = loadConfig({
    NODE_ENV: 'test',
    BFF_URL: 'http://127.0.0.1:1',
    REDIS_URL: 'redis://127.0.0.1:1',
    MEILISEARCH_HOST: 'http://127.0.0.1:1',
    RAG_VECTOR_DATABASE_URL: '',
    RAG_PGLITE_DATA_DIR: isolatedDir,
    RAG_DB_NAME: 'rag_sf_stream_spec',
    ...(isolatedDir
      ? {
          RAG_DOCUMENTS_SNAPSHOT_PATH: join(isolatedDir, 'rag-documents-snapshot.json'),
          RAG_PGDATA_RECOVERY_DIR: join(isolatedDir, 'recovery'),
        }
      : {}),
    INTERNAL_SERVICE_SECRET: 'test-internal-secret-32-chars-minimum-ok',
    CHAT_PII_ENCRYPTION_KEY: 'test-pii-secret-32-chars-minimum-ok-key',
    ...overrides,
  });
  cfg.ollamaOfflineMode = true;
  if (!options?.persistentTempPglite && !overrides.RAG_PGLITE_DATA_DIR) {
    cfg.ragVectorDatabaseUrl = '';
    cfg.ragDataDirRoot = '';
  }
  return cfg;
}

function makeHarnessAndOrchestrator(options?: {
  liveChatFn?: (req: OllamaChatRequest) => Promise<{
    content: string;
    model?: string;
    usedFallback?: boolean;
  }>;
  liveStreamFn?: (req: OllamaChatRequest) => AsyncGenerator<OllamaStreamChunk>;
  orderSummary?: string;
}) {
  const config = makeTestConfig();
  const logger = createLogger('mcp-copilot-test');
  const ollamaClient = new OllamaModelClient({
    baseUrl: options?.liveChatFn || options?.liveStreamFn ? 'http://127.0.0.1:11434' : '',
    offlineMode: !(options?.liveChatFn || options?.liveStreamFn),
    fastModel: 'qwen2.5:3b',
  });

  const embeddingClient = new OllamaEmbeddingClient({
    offlineMode: true,
    numGpu: 0,
  });
  const harness = new AiSecurityHarness({ ollamaClient, embeddingClient });
  const bffClient = new BffPassThroughClient(config.bffUrl, harness.jwtContext, logger);
  const ragService = new CopilotRagService(config, logger, embeddingClient);
  openRagServices.push(ragService);
  const redisCache = new RedisSemanticCache(config.redisUrl, 300);
  const baseExecutors = createLiveToolExecutors(bffClient, ragService, config);

  const executors: LiveToolExecutors = {
    ...baseExecutors,
    getCustomerOrdersAndRmaStatus: vi.fn(async (input) => ({
      authenticated: true,
      orders: [
        {
          orderCode: input.orderCode ?? 'ORD-2026-8888',
          status: 'SHIPPING',
          statusVi: 'Đang giao hàng',
          paymentStatus: 'PAID',
          paymentStatusVi: 'Đã thanh toán',
          totalVnd: 2_890_000,
          itemCount: 1,
          createdAt: '2026-12-18T10:00:00.000Z',
          rmaStatus: null,
          rmaCount: 0,
          orderUrl: `/don-hang/${input.orderCode ?? 'ORD-2026-8888'}`,
          items: [
            {
              productName: 'Áo Blazer Linen Dáng Suông',
              colorName: 'Kem Be',
              sizeCode: 'M',
              qty: 1,
            },
          ],
          shipment: {
            carrier: 'GHN',
            trackingCode: 'GHN88889999',
            status: 'IN_TRANSIT',
            statusVi: 'Đang trung chuyển',
            latestEvent: {
              statusVi: 'Đang trung chuyển',
              location: 'Kho HCM',
              occurredAt: '2026-12-19T05:00:00.000Z',
            },
          },
        },
      ],
      summary:
        options?.orderSummary ??
        'Đơn ORD-2026-8888: Đang giao hàng · Đã thanh toán · 2.890.000₫ · GHN GHN88889999 (Kho HCM) · /don-hang/ORD-2026-8888.',
      sourceMode: 'live-bff' as const,
    })),
  };

  registerAtelierMcpTools(harness, bffClient, ragService, executors);

  if (options?.liveChatFn || options?.liveStreamFn) {
    vi.spyOn(ollamaClient, 'isLiveAvailable').mockReturnValue(true);
    vi.spyOn(ollamaClient, 'checkHealth').mockResolvedValue({
      reachable: true,
      baseUrl: 'http://127.0.0.1:11434',
      models: ['qwen2.5:3b', 'qwen3.5:4b'],
      activeMainModel: 'qwen3.5:4b',
      activeFastModel: 'qwen2.5:3b',
      activeEmbedModel: 'nomic-embed-text',
      circuitState: 'CLOSED',
      latencyMs: 1,
    });
    vi.spyOn(ollamaClient, 'getChatModel').mockReturnValue('qwen2.5:3b');
  }

  const chatSpy = vi.spyOn(ollamaClient, 'chat');
  if (options?.liveChatFn) {
    chatSpy.mockImplementation(async (req) => {
      const out = await options.liveChatFn!(req);
      return {
        content: out.content,
        toolCalls: [],
        model: out.model ?? req.model ?? 'qwen2.5:3b',
        aiProvider: out.usedFallback ? 'rule_fallback' : 'ollama',
        usedFallback: Boolean(out.usedFallback),
        promptEvalCount: 120,
        evalCount: 42,
        totalDurationMs: 250,
        evalDurationMs: 180,
        tokensPerSec: 65,
        latencyMs: 255,
        costUsd: 0,
        circuitState: 'CLOSED',
      };
    });
  }

  const streamSpy = vi.spyOn(ollamaClient, 'chatStream');
  if (options?.liveStreamFn) {
    streamSpy.mockImplementation((req) => options.liveStreamFn!(req));
  }

  const retrieveSpy = vi.spyOn(ragService, 'retrieveStorefront');

  const orchestrator = new RuleBasedMcpOrchestrator(
    harness,
    executors,
    ragService,
    redisCache,
    config,
  );

  return {
    config,
    ollamaClient,
    ragService,
    executors,
    orchestrator,
    chatSpy,
    streamSpy,
    retrieveSpy,
  };
}

const AUTH_CUSTOMER = {
  userId: 'usr-cust-01',
  roles: [Role.CUSTOMER],
  bearerToken: 'Bearer fake-customer-jwt',
  correlationId: 'corr-speed-test',
};

describe('mcp-copilot — Phase 2 & 3: Tool-First Single-Shot, Conditional RAG, Streaming & Prewarm', () => {
  it('reads Local AI speed env vars in loadConfig and exposes activeChatModel on /health', async () => {
    const isolatedDir = createIsolatedRagDir();
    const cfg = loadConfig({
      NODE_ENV: 'test',
      RAG_PGLITE_DATA_DIR: isolatedDir,
      RAG_DB_NAME: 'rag_sf_health_spec',
      RAG_DOCUMENTS_SNAPSHOT_PATH: join(isolatedDir, 'rag-documents-snapshot.json'),
      RAG_PGDATA_RECOVERY_DIR: join(isolatedDir, 'recovery'),
      OLLAMA_FAST_MODEL: 'qwen3:4b-instruct-2507-q4_K_M',
      OLLAMA_EMBED_NUM_GPU: '0',
      OLLAMA_CHAT_NUM_PREDICT: '280',
      OLLAMA_PREWARM_ON_STARTUP: 'false',
    });
    expect(cfg.ollamaFastModel).toBe('qwen3:4b-instruct-2507-q4_K_M');
    expect(cfg.ollamaEmbedNumGpu).toBe(0);
    expect(cfg.ollamaChatNumPredict).toBe(280);
    expect(cfg.ollamaPrewarmOnStartup).toBe(false);

    cfg.ollamaOfflineMode = true;
    const app = createMcpCopilotServer(cfg, {
      disableHttpRealtimeCallback: true,
      lifecycleSweepIntervalMs: 0,
    });
    try {
      const prewarm = await app.prewarmLocalModels();
      expect(prewarm.skipped).toBe(true);

      await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        metadata: { activeChatModel: string; embedNumGpu: number; chatNumPredict: number };
      };
      expect(body.metadata.activeChatModel).toBe('qwen3:4b-instruct-2507-q4_K_M');
      expect(body.metadata.embedNumGpu).toBe(0);
      expect(body.metadata.chatNumPredict).toBe(280);
    } finally {
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
      await app.close();
    }
  });

  it('recognizes conversational Vietnamese order lookup phrases and skips RAG completely', async () => {
    const phrases = [
      'đơn hàng của tôi đi đến đâu r',
      'đơn của e giao chưa ạ',
      'đơn của mình giao chưa',
      'ship tới đâu rồi shop ơi',
      'hàng đặt sao chưa thấy vậy',
      'cho em xin mã vận đơn với',
      'bao giờ giao tới nơi ạ',
      'đơn tới đâu rồi',
    ];

    for (const msg of phrases) {
      const { orchestrator, retrieveSpy, executors } = makeHarnessAndOrchestrator();
      const res = await orchestrator.handleChat(
        { message: msg, portal: 'STOREFRONT', channel: ChatChannel.STOREFRONT },
        AUTH_CUSTOMER,
      );
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.data.detectedIntent).toBe('ORDER_RMA_INQUIRY');
      expect(res.data.ragStatus).toBe('SKIPPED');
      expect(retrieveSpy).not.toHaveBeenCalled();
      expect(executors.getCustomerOrdersAndRmaStatus).toHaveBeenCalledTimes(1);
    }
  });

  it('answers pure GREETING at Tier-0 with 0 RAG calls and 0 LLM calls', async () => {
    const { orchestrator, retrieveSpy, chatSpy, streamSpy } = makeHarnessAndOrchestrator({
      liveChatFn: async () => ({ content: 'should not be called' }),
    });

    const res = await orchestrator.handleChat(
      { message: 'Chào shop!', portal: 'STOREFRONT', channel: ChatChannel.STOREFRONT },
      AUTH_CUSTOMER,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.detectedIntent).toBe('GREETING');
    expect(res.data.tier).toBe('TIER_0');
    expect(res.data.ragStatus).toBe('SKIPPED');
    expect(retrieveSpy).not.toHaveBeenCalled();
    expect(chatSpy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();
  });

  it('skips RAG on measured size queries but runs RAG on policy queries', async () => {
    const sizeEnv = makeHarnessAndOrchestrator();
    const sizeRes = await sizeEnv.orchestrator.handleChat(
      {
        message: 'Mình cao 164cm nặng 54kg mặc size gì?',
        portal: 'STOREFRONT',
        channel: ChatChannel.STOREFRONT,
      },
      AUTH_CUSTOMER,
    );
    expect(sizeRes.ok).toBe(true);
    if (sizeRes.ok) {
      expect(sizeRes.data.detectedIntent).toBe('SIZE_RECOMMENDATION');
      expect(sizeRes.data.ragStatus).toBe('SKIPPED');
    }
    expect(sizeEnv.retrieveSpy).not.toHaveBeenCalled();

    const policyEnv = makeHarnessAndOrchestrator();
    const policyRes = await policyEnv.orchestrator.handleChat(
      {
        message: 'Chính sách đổi size 14 ngày của TryVibe như thế nào?',
        portal: 'STOREFRONT',
        channel: ChatChannel.STOREFRONT,
        bypassCache: true,
      },
      AUTH_CUSTOMER,
    );
    expect(policyRes.ok).toBe(true);
    expect(policyEnv.retrieveSpy).toHaveBeenCalledTimes(1);
  });

  it('runs Tool-First Single-Shot LLM (exactly 1 LLM call, 6 turns history, think:false, preamble + PII scrubbed)', async () => {
    const history20 = Array.from({ length: 10 }, (_, idx) => [
      { role: 'user' as const, content: `Câu hỏi cũ ${idx + 1}` },
      { role: 'assistant' as const, content: `Trả lời cũ ${idx + 1}` },
    ]).flat();

    const { orchestrator, chatSpy, retrieveSpy } = makeHarnessAndOrchestrator({
      liveChatFn: async () => ({
        content:
          'Okay, let me check the order details carefully.\n\nDạ, đơn **ORD-2026-8888** của chị đang giao qua GHN (mã GHN88889999).\n- Xem chi tiết: /don-hang/ORD-2026-8888\n- Hotline nội bộ 0901234567',
      }),
    });

    const res = await orchestrator.handleChat(
      {
        message: 'đơn hàng của tôi đi đến đâu r?',
        portal: 'STOREFRONT',
        channel: ChatChannel.STOREFRONT,
        history: history20,
      },
      AUTH_CUSTOMER,
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Exactly 1 LLM call (no 3-step loop, no second synthesis!)
    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(retrieveSpy).not.toHaveBeenCalled();

    const callArg = chatSpy.mock.calls[0][0];
    expect(callArg.model).toBe('qwen2.5:3b');
    expect(callArg.think).toBe(false);
    expect(callArg.numPredict).toBe(320);
    expect(callArg.timeoutMs).toBe(STOREFRONT_SINGLE_SHOT_TIMEOUT_MS);
    expect(callArg.tools).toBeUndefined();
    // 1 system + 12 messages (6 recent turns) + 1 user prompt = 14
    expect(callArg.messages).toHaveLength(1 + STOREFRONT_HISTORY_MAX_MESSAGES + 1);
    expect(callArg.messages[1].content).toBe('Câu hỏi cũ 5');
    expect(callArg.messages[12].content).toBe('Trả lời cũ 10');

    // Untagged English reasoning preamble stripped + phone PII masked
    expect(res.data.reply).not.toContain('Okay, let me check');
    expect(res.data.reply).toContain('ORD-2026-8888');
    expect(res.data.reply).toContain('/don-hang/ORD-2026-8888');
    expect(res.data.reply).not.toContain('0901234567');
  });

  it('streams sanitized deltas via onStage + onDelta hooks and falls back to chat() on stream failure', async () => {
    const stages: string[] = [];
    const deltas: Array<{ delta: string; accumulated: string }> = [];

    const streamEnv = makeHarnessAndOrchestrator({
      liveStreamFn: async function* () {
        yield { delta: 'Okay, thinking...\n\n', done: false, model: 'qwen2.5:3b', costUsd: 0 };
        yield { delta: 'Dạ, đơn ORD-2026-8888 ', done: false, model: 'qwen2.5:3b', costUsd: 0 };
        await new Promise((r) => setTimeout(r, 80));
        yield {
          delta: 'đang giao qua GHN (/don-hang/ORD-2026-8888).',
          done: true,
          model: 'qwen2.5:3b',
          promptEvalCount: 100,
          evalCount: 25,
          totalDurationMs: 120,
          tokensPerSec: 80,
          costUsd: 0,
        };
      },
    });

    const streamRes = await streamEnv.orchestrator.handleChat(
      {
        message: 'đơn của mình giao chưa',
        portal: 'STOREFRONT',
        channel: ChatChannel.STOREFRONT,
      },
      AUTH_CUSTOMER,
      {
        onStage: (label) => {
          stages.push(label);
        },
        onDelta: (delta, accumulated) => {
          deltas.push({ delta, accumulated });
        },
      },
    );

    expect(streamRes.ok).toBe(true);
    if (!streamRes.ok) return;
    expect(stages).toEqual([
      'Đang tra cứu đơn hàng & mã vận đơn...',
      'Đang soạn câu trả lời...',
    ]);
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    expect(deltas.every((d) => !d.accumulated.includes('Okay, thinking'))).toBe(true);
    expect(deltas[deltas.length - 1].accumulated).toContain('ORD-2026-8888');
    expect(streamEnv.chatSpy).not.toHaveBeenCalled();

    // Stream error -> transparent fallback to chat()
    const failEnv = makeHarnessAndOrchestrator({
      liveStreamFn: async function* () {
        throw new Error('stream broken');
        yield { delta: '', done: true, costUsd: 0 };
      },
      liveChatFn: async () => ({
        content: 'Dạ, đơn ORD-2026-8888 của chị đang được giao ạ.',
      }),
    });
    const fallbackRes = await failEnv.orchestrator.handleChat(
      {
        message: 'kiểm tra đơn giúp em',
        portal: 'STOREFRONT',
        channel: ChatChannel.STOREFRONT,
      },
      AUTH_CUSTOMER,
      {
        onDelta: () => undefined,
      },
    );
    expect(fallbackRes.ok).toBe(true);
    if (fallbackRes.ok) {
      expect(fallbackRes.data.reply).toContain('ORD-2026-8888');
      expect(fallbackRes.data.fallbackUsed).toBe(false);
    }
    expect(failEnv.chatSpy).toHaveBeenCalledTimes(1);
  });

  it('ChatSessionService.sendMessage emits chat:typing(stageLabel) -> chat:stream(done:false) -> chat:stream(done:true) -> chat:message', async () => {
    const cfg = makeTestConfig({}, { persistentTempPglite: true });
    const realtimeEvents: InternalChatRealtimeEvent[] = [];
    const app = createMcpCopilotServer(cfg, {
      disableHttpRealtimeCallback: true,
      lifecycleSweepIntervalMs: 0,
      onRealtimeEvent: (ev) => {
        realtimeEvents.push(ev);
      },
    });

    try {
      vi.spyOn(app.harness.ollamaClient, 'isLiveAvailable').mockReturnValue(true);
      vi.spyOn(app.harness.ollamaClient, 'checkHealth').mockResolvedValue({
        reachable: true,
        baseUrl: 'http://127.0.0.1:11434',
        models: ['qwen2.5:3b'],
        activeMainModel: 'qwen2.5:3b',
        activeFastModel: 'qwen2.5:3b',
        activeEmbedModel: 'nomic-embed-text',
        circuitState: 'CLOSED',
        latencyMs: 1,
      });
      vi.spyOn(app.harness.ollamaClient, 'getChatModel').mockReturnValue('qwen2.5:3b');
      vi.spyOn(app.harness.ollamaClient, 'chatStream').mockImplementation(async function* () {
        yield { delta: 'Dạ, với chiều cao 164cm ', done: false, model: 'qwen2.5:3b', costUsd: 0 };
        await new Promise((r) => setTimeout(r, 80));
        yield {
          delta: 'chị mặc Size M sẽ rất vừa vặn ạ.',
          done: true,
          model: 'qwen2.5:3b',
          promptEvalCount: 90,
          evalCount: 20,
          totalDurationMs: 100,
          tokensPerSec: 70,
          costUsd: 0,
        };
      });

      const created = await app.chatSessionService.createSession(
        { channel: ChatChannel.STOREFRONT, guestSessionId: 'guest-stream-01' },
        { userId: 'guest:stream-01', roles: [Role.CUSTOMER], correlationId: 'corr-s1' },
      );

      realtimeEvents.length = 0;
      const sent = await app.chatSessionService.sendMessage(
        created.id,
        {
          message: 'Mình cao 164cm nặng 54kg mặc size gì?',
          guestSessionId: 'guest-stream-01',
        },
        { userId: 'guest:stream-01', roles: [Role.CUSTOMER], correlationId: 'corr-s2' },
      );

      expect(sent.assistantMessage?.contentRedacted).toContain('Size M');

      const typingEvents = realtimeEvents.filter((e) => e.event === CHAT_SOCKET_EVENTS.TYPING);
      const streamEvents = realtimeEvents.filter((e) => e.event === CHAT_SOCKET_EVENTS.STREAM);
      const aiMsgIdx = realtimeEvents.findIndex(
        (e) =>
          e.event === CHAT_SOCKET_EVENTS.MESSAGE &&
          (e.payload.message as { senderType?: string } | undefined)?.senderType === 'AI_ASSISTANT',
      );
      const doneStreamIdx = realtimeEvents.findIndex(
        (e) => e.event === CHAT_SOCKET_EVENTS.STREAM && e.payload.done === true,
      );

      expect(typingEvents.length).toBeGreaterThanOrEqual(2);
      for (const ev of typingEvents) {
        const parsed = ChatTypingEventPayloadSchema.parse(ev.payload);
        expect(parsed.isTyping).toBe(true);
        expect(parsed.stageLabel).toBeTruthy();
        expect(ev.notifyAdminQueue).toBe(false);
      }

      expect(streamEvents.length).toBeGreaterThanOrEqual(2);
      const parsedStreams = streamEvents.map((e) => ChatStreamEventPayloadSchema.parse(e.payload));
      expect(parsedStreams.some((s) => s.done === false && s.delta.length > 0)).toBe(true);
      expect(parsedStreams[parsedStreams.length - 1].done).toBe(true);
      // Every stream chunk shares the same streamId
      expect(new Set(parsedStreams.map((s) => s.streamId)).size).toBe(1);
      // Terminal chat:stream(done:true) is emitted BEFORE persisted AI chat:message
      expect(doneStreamIdx).toBeGreaterThan(-1);
      expect(aiMsgIdx).toBeGreaterThan(doneStreamIdx);
    } finally {
      await app.close();
    }
  });
});
